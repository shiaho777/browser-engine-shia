export { compileGlsl } from "./gl/glsl.js";
export type { GLSLProgram, GLSLCompileResult } from "./gl/glsl.js";
export { GlslRunner, DiscardSignal } from "./gl/interp.js";
export type { GLValue, ShaderEnv } from "./gl/interp.js";
export { WebGLCore, GL } from "./gl/context.js";
export { createNativeWebGLDevice, nativeWebGLMode, type NativeWebGLDevice } from "./gl/native.js";
export type {
  GLContextAttributes,
  GLBuffer,
  GLShader,
  GLProgram,
  GLTexture,
} from "./gl/context.js";
