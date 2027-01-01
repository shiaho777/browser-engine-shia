import { lookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";

export type AddressSpace = "public" | "private" | "local";

export function isAddressSpace(value: unknown): value is AddressSpace {
  return value === "public" || value === "private" || value === "local";
}

export interface NetworkAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type NetworkAddressResolver = (host: string) => Promise<readonly NetworkAddress[]>;

export interface NetworkPeer {
  readonly addressSpace: AddressSpace;
  readonly addresses: readonly NetworkAddress[];
}

const local = new BlockList();
local.addSubnet("0.0.0.0", 8);
local.addSubnet("127.0.0.0", 8);
local.addSubnet("198.18.0.0", 15);
local.addAddress("::", "ipv6");
local.addAddress("::1", "ipv6");

const privateAddresses = new BlockList();
privateAddresses.addSubnet("10.0.0.0", 8);
privateAddresses.addSubnet("100.64.0.0", 10);
privateAddresses.addSubnet("169.254.0.0", 16);
privateAddresses.addSubnet("172.16.0.0", 12);
privateAddresses.addSubnet("192.168.0.0", 16);
privateAddresses.addSubnet("fc00::", 7, "ipv6");
privateAddresses.addSubnet("fe80::", 10, "ipv6");

const addressSpaceRank: Readonly<Record<AddressSpace, number>> = { public: 0, private: 1, local: 2 };

export function addressSpaceForIp(address: string): AddressSpace {
  const ip = address.split("%", 1)[0]!;
  const family = isIP(ip);
  if (family === 0) return "public";
  const kind = family === 4 ? "ipv4" : "ipv6";
  if (local.check(ip, kind)) return "local";
  return privateAddresses.check(ip, kind) ? "private" : "public";
}

export function isMorePrivate(source: AddressSpace, target: AddressSpace): boolean {
  return addressSpaceRank[target] > addressSpaceRank[source];
}

export function networkHost(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

export function literalAddressSpace(url: string | undefined): AddressSpace {
  if (url === undefined || !URL.canParse(url)) return "public";
  const host = networkHost(new URL(url)).replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "local";
  return addressSpaceForIp(host);
}

export const resolveNetworkAddresses: NetworkAddressResolver = async (host) => {
  const name = host.replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) {
    return [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }];
  }
  const addresses = await lookup(host, { all: true });
  return addresses.filter((entry): entry is NetworkAddress => entry.family === 4 || entry.family === 6);
};

export function resolveNetworkPeer(url: URL, resolve: NetworkAddressResolver | undefined): NetworkPeer | Promise<NetworkPeer> {
  const host = networkHost(url);
  if (isIP(host) !== 0 || resolve === undefined) return { addressSpace: literalAddressSpace(url.href), addresses: [] };
  return resolve(host).then(addresses => {
    const first = addresses.find((entry) => isIP(entry.address) === entry.family);
    if (first === undefined) throw new Error(`network:dns: no address found for ${host}`);
    const addressSpace = addressSpaceForIp(first.address);
    return {
      addressSpace,
      addresses: addresses.filter((entry) => isIP(entry.address) === entry.family && addressSpaceForIp(entry.address) === addressSpace),
    };
  });
}

export function pinnedAddressLookup(peer: NetworkPeer): LookupFunction | undefined {
  const first = peer.addresses[0];
  if (first === undefined) return undefined;
  return (_hostname, options, callback) => {
    if (options.all === true) callback(null, [...peer.addresses]);
    else callback(null, first.address, first.family);
  };
}
