#include <node.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <dlfcn.h>
#include <memory>
#include <new>
#include <sys/mman.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <malloc/malloc.h>
#include <mach/mach.h>
#include <mach/mach_vm.h>
#elif defined(__GLIBC__)
#include <malloc.h>
#endif

#if !defined(V8_ENABLE_SANDBOX)
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <cerrno>
#if defined(__linux__)
#include <sys/syscall.h>
#include <linux/memfd.h>
#endif

static constexpr size_t controlBytes = 65536;
static constexpr size_t pcmBytes = 3 << 20;
static constexpr size_t videoBytes = (24 << 20) + controlBytes;
static constexpr size_t pcmSlots = 8;
static constexpr size_t mediaSlots = pcmSlots + 3;
static constexpr size_t patchBytes = (4 << 20) + (16 << 20);
static constexpr size_t patchStart = controlBytes + pcmBytes * pcmSlots + videoBytes * (mediaSlots - pcmSlots);

static constexpr size_t exchangeBytes = patchStart + patchBytes;

static void sendPatchFd(const v8::FunctionCallbackInfo<v8::Value>& args) {
  if (!args[0]->IsUint32() || !args[1]->IsUint32()) return;
  const int socket = args[0].As<v8::Uint32>()->Value();
  const int fd = args[1].As<v8::Uint32>()->Value();
  struct stat info;
  if (fd < 3 || socket < 3 || fstat(fd, &info) || info.st_size != exchangeBytes) return;
  char marker = 'P';
  struct iovec data = { &marker, 1 };
  alignas(struct cmsghdr) char control[CMSG_SPACE(sizeof(int))] = {};
  struct msghdr message = {};
  message.msg_iov = &data;
  message.msg_iovlen = 1;
  message.msg_control = control;
  message.msg_controllen = sizeof(control);
  auto* header = CMSG_FIRSTHDR(&message);
  header->cmsg_level = SOL_SOCKET;
  header->cmsg_type = SCM_RIGHTS;
  header->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(header), &fd, sizeof(fd));
  ssize_t n;
  do { n = sendmsg(socket, &message, MSG_DONTWAIT | MSG_NOSIGNAL); } while (n < 0 && errno == EINTR);
  args.GetReturnValue().Set(n == 1);
}

static void mapPatches(const v8::FunctionCallbackInfo<v8::Value>& args) {
  if (!args[0]->IsUint32()) return;
  const int fd = args[0].As<v8::Uint32>()->Value();
  struct stat info;
  if (fd < 3 || fstat(fd, &info) || info.st_size != exchangeBytes) return;
  void* data = mmap(nullptr, patchBytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, patchStart);
  if (data == MAP_FAILED) return;
  auto backing = v8::SharedArrayBuffer::NewBackingStore(data, patchBytes,
    [](void* address, size_t size, void*) { munmap(address, size); }, nullptr);
  args.GetReturnValue().Set(v8::SharedArrayBuffer::New(args.GetIsolate(), std::move(backing)));
}

static void createExchange(const v8::FunctionCallbackInfo<v8::Value>& args) {
  int fd = -1;
#if defined(__linux__) && defined(SYS_memfd_create)
  fd = syscall(SYS_memfd_create, "shia-media", MFD_CLOEXEC | MFD_ALLOW_SEALING);
#elif defined(__APPLE__)
  char name[32];
  snprintf(name, sizeof(name), "/shia-%08x%08x", arc4random(), arc4random());
  fd = shm_open(name, O_CREAT | O_EXCL | O_RDWR, 0600);
  if (fd >= 0 && shm_unlink(name)) {
    close(fd);
    return;
  }
#endif
  if (fd < 0) return;
  if (ftruncate(fd, exchangeBytes)
#if defined(__linux__)
      || fcntl(fd, F_ADD_SEALS, F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL) < 0
#endif
  ) {
    close(fd);
    return;
  }
  args.GetReturnValue().Set(fd);
}

struct MediaLease {
  uint64_t* control;
  size_t slot;
};

static void releaseMedia(void* data, size_t size, void* arg) {
  auto* lease = static_cast<MediaLease*>(arg);
  munmap(data, size);
  __atomic_fetch_sub(lease->control + lease->slot, 1, __ATOMIC_RELEASE);
  munmap(lease->control, controlBytes);
  delete lease;
}

static void mapExchange(const v8::FunctionCallbackInfo<v8::Value>& args) {
  if (!args[0]->IsUint32() || !args[1]->IsUint32() || !args[2]->IsBoolean()) return;
  const int fd = args[0].As<v8::Uint32>()->Value();
  const size_t size = args[1].As<v8::Uint32>()->Value();
  const bool video = args[2]->IsTrue();
  const bool reader = args.Length() > 3;
  if (reader && (!args[3]->IsUint32() || !args[4]->IsUint32())) return;
  const size_t first = video ? pcmSlots : 0, limit = video ? mediaSlots : pcmSlots;
  const size_t capacity = video ? videoBytes : pcmBytes;
  if (!size || size > capacity || fd < 3) return;
  struct stat info;
  if (fstat(fd, &info) || info.st_size != exchangeBytes) return;
  const size_t from = reader ? args[3].As<v8::Uint32>()->Value() : first;
  if (from < first || from >= limit) return;
  auto* control = static_cast<uint64_t*>(mmap(nullptr, controlBytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0));
  if (control == MAP_FAILED) return;
  for (size_t i = from; i < (reader ? from + 1 : limit); ++i) {
    auto current = __atomic_load_n(control + i, __ATOMIC_ACQUIRE);
    uint64_t next = 0;
    bool claimed = false;
    for (int attempt = 0; attempt < 8; ++attempt) {
      const auto refs = static_cast<uint32_t>(current);
      const uint32_t version = current >> 32;
      if (reader ? !refs || refs >= 1024 || version != args[4].As<v8::Uint32>()->Value() : refs != 0) break;
      next = reader ? current + 1 : (current + (uint64_t{1} << 32)) | 1;
      if (__atomic_compare_exchange_n(control + i, &current, next, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        claimed = true;
        break;
      }
    }
    if (!claimed) continue;
    const size_t offset = controlBytes + (video ? pcmSlots * pcmBytes : 0) + (i - first) * capacity;
    void* data = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, offset);
    if (data == MAP_FAILED) {
      __atomic_fetch_sub(control + i, 1, __ATOMIC_RELEASE);
      break;
    }
    if (video && !reader) memset(data, 0, std::min<size_t>(size, 64));
    auto backing = v8::SharedArrayBuffer::NewBackingStore(data, size, releaseMedia, new MediaLease{control, i});
    auto* isolate = args.GetIsolate();
    auto result = v8::Array::New(isolate, 3);
    auto context = isolate->GetCurrentContext();
    result->Set(context, 0, v8::SharedArrayBuffer::New(isolate, std::move(backing))).Check();
    result->Set(context, 1, v8::Integer::NewFromUnsigned(isolate, i)).Check();
    result->Set(context, 2, v8::Integer::NewFromUnsigned(isolate, next >> 32)).Check();
    args.GetReturnValue().Set(result);
    return;
  }
  munmap(control, controlBytes);
}
#endif

static void background(const v8::FunctionCallbackInfo<v8::Value>& args) {
  auto* isolate = args.GetIsolate();
  const bool reduced = args[0]->IsTrue();
  isolate->SetPriority(reduced ? v8::Isolate::Priority::kBestEffort : v8::Isolate::Priority::kUserBlocking);
  isolate->SetMemorySaverMode(reduced || args[1]->IsTrue());
}

static void pressure(const v8::FunctionCallbackInfo<v8::Value>& args) {
  args.GetIsolate()->MemoryPressureNotification(v8::MemoryPressureLevel::kModerate);
}

static void relieveAllocator() {
  static std::atomic<int64_t> next{0};
  const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
    std::chrono::steady_clock::now().time_since_epoch()).count();
  auto deadline = next.load(std::memory_order_relaxed);
  if (now < deadline || !next.compare_exchange_strong(deadline, now + 500, std::memory_order_relaxed)) return;
#if defined(__APPLE__)
  malloc_zone_pressure_relief(nullptr, 0);
#elif defined(__GLIBC__)
  malloc_trim(0);
#endif
}

static constexpr size_t minRaster = 512 * 1024;
static constexpr size_t maxRaster = 16 * 1024 * 1024;

static void unmapRaster(void* data, size_t size, void*) {
  munmap(data, size);
}

static void exposeRaster(const v8::FunctionCallbackInfo<v8::Value>& args, void* data, size_t size) {
  auto backing = v8::ArrayBuffer::NewBackingStore(data, size, unmapRaster, nullptr);
  args.GetReturnValue().Set(v8::ArrayBuffer::New(args.GetIsolate(), std::move(backing)));
}

static void allocateRaster(const v8::FunctionCallbackInfo<v8::Value>& args) {
  if (!args[0]->IsUint32()) return;
  const size_t size = args[0].As<v8::Uint32>()->Value();
  if (size < minRaster || size > maxRaster) return;
  void* data = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (data != MAP_FAILED) exposeRaster(args, data, size);
}

#if defined(__APPLE__)
static void snapshotRaster(const v8::FunctionCallbackInfo<v8::Value>& args) {
  if (!args[0]->IsArrayBuffer()) return;
  auto source = args[0].As<v8::ArrayBuffer>();
  const size_t size = source->ByteLength();
  if (size < minRaster || size > maxRaster || source->WasDetached()) return;
  const auto start = reinterpret_cast<mach_vm_address_t>(source->Data());
  if (!start || start % vm_page_size) return;
  void* data = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (data == MAP_FAILED) return;
  const size_t full = size - size % vm_page_size;
  if (mach_vm_copy(mach_task_self(), start, full, reinterpret_cast<mach_vm_address_t>(data)) != KERN_SUCCESS) {
    munmap(data, size);
    return;
  }
  if (size != full) std::memcpy(static_cast<char*>(data) + full, static_cast<char*>(source->Data()) + full, size - full);
  exposeRaster(args, data, size);
}
#endif

struct RasterCodec {
  struct Input { const void* src; size_t size; size_t pos; };
  struct Output { void* dst; size_t size; size_t pos; };
  using Reset = size_t (*)(void*, int);
  using Parameter = size_t (*)(void*, int, int);
  using Pledge = size_t (*)(void*, unsigned long long);
  using Stream = size_t (*)(void*, Output*, Input*, int);
  using Error = unsigned (*)(size_t);
  const Reset reset = reinterpret_cast<Reset>(dlsym(RTLD_DEFAULT, "ZSTD_CCtx_reset"));
  const Parameter parameter = reinterpret_cast<Parameter>(dlsym(RTLD_DEFAULT, "ZSTD_CCtx_setParameter"));
  const Pledge pledge = reinterpret_cast<Pledge>(dlsym(RTLD_DEFAULT, "ZSTD_CCtx_setPledgedSrcSize"));
  const Stream stream = reinterpret_cast<Stream>(dlsym(RTLD_DEFAULT, "ZSTD_compressStream2"));
  const Error error = reinterpret_cast<Error>(dlsym(RTLD_DEFAULT, "ZSTD_isError"));
  size_t bandTotal = 0;
  size_t bandInput = 0;
  size_t bandOutput = 0;
  using Create = void* (*)();
  using Release = size_t (*)(void*);
  using Encode = size_t (*)(void*, void*, size_t, const void*, size_t, int);
  using Decode = size_t (*)(void*, void*, size_t, const void*, size_t);
  using FrameSize = size_t (*)(const void*, size_t);
  const Create create = reinterpret_cast<Create>(dlsym(RTLD_DEFAULT, "ZSTD_createCCtx"));
  const Release release = reinterpret_cast<Release>(dlsym(RTLD_DEFAULT, "ZSTD_freeCCtx"));
  const Encode encode = reinterpret_cast<Encode>(dlsym(RTLD_DEFAULT, "ZSTD_compressCCtx"));
  const Create createDecoder = reinterpret_cast<Create>(dlsym(RTLD_DEFAULT, "ZSTD_createDCtx"));
  const Release releaseDecoder = reinterpret_cast<Release>(dlsym(RTLD_DEFAULT, "ZSTD_freeDCtx"));
  const Decode decode = reinterpret_cast<Decode>(dlsym(RTLD_DEFAULT, "ZSTD_decompressDCtx"));
  const FrameSize frameSize = reinterpret_cast<FrameSize>(dlsym(RTLD_DEFAULT, "ZSTD_findFrameCompressedSize"));
  void* context = nullptr;
  void* decoder = nullptr;
  static constexpr size_t limit = 512 * 1024;
  std::unique_ptr<unsigned char[]> bytes;
  bool ready() {
    if (!create || !release || !encode) return false;
    if (!context) context = create();
    if (!bytes) bytes.reset(new (std::nothrow) unsigned char[limit]);
    return context && bytes;
  }
  void clear() {
    bandTotal = 0;
    if (context) release(context);
    if (decoder) releaseDecoder(decoder);
    context = nullptr;
    decoder = nullptr;
    bytes.reset();
  }
  ~RasterCodec() { clear(); }
};

static RasterCodec* rasterCodec(const v8::FunctionCallbackInfo<v8::Value>& args) {
  return static_cast<RasterCodec*>(args.Data().As<v8::External>()->Value());
}

static void releaseCodec(const v8::FunctionCallbackInfo<v8::Value>& args) {
  rasterCodec(args)->clear();
  if (args[0]->IsTrue()) relieveAllocator();
}

static void trimRaster(const v8::FunctionCallbackInfo<v8::Value>& args) {
  releaseCodec(args);
  args.GetIsolate()->LowMemoryNotification();
  relieveAllocator();
}

static void encodeBand(const v8::FunctionCallbackInfo<v8::Value>& args) {
  auto* codec = rasterCodec(args);
  const size_t active = codec->bandTotal;
  codec->bandTotal = 0;
  if (!args[0]->IsUint8ClampedArray() || !args[1]->IsUint32() || !args[2]->IsUint32()) return;
  auto view = args[0].As<v8::Uint8ClampedArray>();
  const size_t offset = args[1].As<v8::Uint32>()->Value();
  const size_t total = args[2].As<v8::Uint32>()->Value();
  const size_t length = view->ByteLength();
  if (total < 1024 * 1024 || total > 16 * 1024 * 1024 || offset >= total || !length || length > total - offset) return;
  auto buffer = view->Buffer();
  if (buffer->WasDetached() || buffer->GetBackingStore()->IsShared()) return;
  if (offset == 0) {
    if (!codec->reset || !codec->parameter || !codec->pledge || !codec->stream || !codec->error || !codec->ready()) return;
    constexpr int sessionAndParameters = 3, compressionLevel = 100, windowLog = 101;
    if (codec->error(codec->reset(codec->context, sessionAndParameters)) ||
        codec->error(codec->parameter(codec->context, compressionLevel, -2)) ||
        codec->error(codec->parameter(codec->context, windowLog, 17)) ||
        codec->error(codec->pledge(codec->context, total))) return;
    codec->bandOutput = 0;
  } else if (active != total || codec->bandInput != offset) return;
  RasterCodec::Input input{static_cast<const unsigned char*>(buffer->Data()) + view->ByteOffset(), length, 0};
  RasterCodec::Output output{codec->bytes.get(), 256 * 1024, codec->bandOutput};
  const bool last = offset + length == total;
  constexpr int continueFrame = 0, endFrame = 2;
  const size_t pending = codec->stream(codec->context, &output, &input, last ? endFrame : continueFrame);
  if (codec->error(pending) || input.pos != length || output.pos >= output.size) return;
  if (!last) {
    codec->bandTotal = total;
    codec->bandInput = offset + length;
    codec->bandOutput = output.pos;
    args.GetReturnValue().Set(true);
    return;
  }
  if (pending || !output.pos) return;
  auto result = v8::ArrayBuffer::New(args.GetIsolate(), output.pos);
  std::memcpy(result->Data(), codec->bytes.get(), output.pos);
  args.GetReturnValue().Set(v8::Uint8Array::New(result, 0, output.pos));
}

static void encodeRaster(const v8::FunctionCallbackInfo<v8::Value>& args) {
  if (!args[0]->IsUint8ClampedArray()) return;
  auto input = args[0].As<v8::Uint8ClampedArray>();
  const size_t size = input->ByteLength();
  if (size < 128 * 1024 || size > maxRaster) return;
  auto buffer = input->Buffer();
  if (buffer->WasDetached() || buffer->GetBackingStore()->IsShared()) return;
  auto* encoder = rasterCodec(args);
  encoder->bandTotal = 0;
  if (!encoder->ready()) return;
  const auto* source = static_cast<const unsigned char*>(buffer->Data()) + input->ByteOffset();
  const auto limit = std::min(size / 2, RasterCodec::limit);
  const size_t length = encoder->encode(encoder->context, encoder->bytes.get(), limit, source, size, -2);
  auto* isolate = args.GetIsolate();
  if (!length || length > limit) {
    args.GetReturnValue().Set(v8::Null(isolate));
    return;
  }
  auto result = v8::ArrayBuffer::New(isolate, length);
  std::memcpy(result->Data(), encoder->bytes.get(), length);
  args.GetReturnValue().Set(v8::Uint8Array::New(result, 0, length));
}

static void decodeRaster(const v8::FunctionCallbackInfo<v8::Value>& args) {
  if (!args[0]->IsUint8Array() || !args[1]->IsUint32()) return;
  const size_t size = args[1].As<v8::Uint32>()->Value();
  auto input = args[0].As<v8::Uint8Array>();
  const size_t length = input->ByteLength();
  if (size < 128 * 1024 || size > maxRaster || !length || length > size / 2) return;
  auto buffer = input->Buffer();
  if (buffer->WasDetached() || buffer->GetBackingStore()->IsShared()) return;
  auto* codec = rasterCodec(args);
  if (!codec->decoder) {
    if (!codec->decode || !codec->frameSize || !codec->createDecoder || !codec->releaseDecoder) return;
    codec->decoder = codec->createDecoder();
    if (!codec->decoder) return;
  }
  const auto* bytes = static_cast<const unsigned char*>(buffer->Data()) + input->ByteOffset();
  if (codec->frameSize(bytes, length) != length) return;
  if (args[2]->IsArrayBuffer()) {
    auto target = args[2].As<v8::ArrayBuffer>();
    if (target->WasDetached() || target->ByteLength() != size || target->GetBackingStore()->IsShared() ||
        buffer->GetBackingStore() == target->GetBackingStore()) return;
    if (codec->decode(codec->decoder, target->Data(), size, bytes, length) == size) args.GetReturnValue().Set(target);
    return;
  }
  void* data = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (data == MAP_FAILED) return;
  if (codec->decode(codec->decoder, data, size, bytes, length) != size) {
    munmap(data, size);
    return;
  }
  exposeRaster(args, data, size);
}

NODE_MODULE_INIT() {
  NODE_SET_METHOD(exports, "background", background);
  NODE_SET_METHOD(exports, "pressure", pressure);
  auto* isolate = context->GetIsolate();
  auto* codec = new RasterCodec();
  node::AddEnvironmentCleanupHook(isolate, [](void* ptr) { delete static_cast<RasterCodec*>(ptr); }, codec);
  auto method = [&](const char* name, v8::FunctionCallback callback) {
    auto fn = v8::Function::New(context, callback, v8::External::New(isolate, codec)).ToLocalChecked();
    exports->Set(context, v8::String::NewFromUtf8(isolate, name).ToLocalChecked(), fn).Check();
  };
  method("trim", trimRaster);
  method("releaseCodec", releaseCodec);
  method("encodeRaster", encodeRaster);
  if (codec->stream && codec->reset && codec->parameter && codec->pledge && codec->error) method("encodeBand", encodeBand);
#if !defined(V8_ENABLE_SANDBOX)
  NODE_SET_METHOD(exports, "createExchange", createExchange);
  NODE_SET_METHOD(exports, "mapExchange", mapExchange);
  NODE_SET_METHOD(exports, "mapPatches", mapPatches);
  NODE_SET_METHOD(exports, "sendPatchFd", sendPatchFd);
  NODE_SET_METHOD(exports, "allocateRaster", allocateRaster);
  method("decodeRaster", decodeRaster);
#if defined(__APPLE__)
  NODE_SET_METHOD(exports, "snapshotRaster", snapshotRaster);
#endif
#endif
}
