# HSTS preload data

`hsts-preload.br` contains Firefox’s HSTS preload hosts and their `includeSubDomains` flags. The first line of the decompressed file gives the upstream expiry as milliseconds since the Unix epoch. Each following line contains a hostname and a tab-separated flag.

`hsts-preload.json` records the exact Mozilla source revision, its SHA-256 digest, the expiry, and the entry count. The source list and its bundled representation are covered by the Mozilla Public License 2.0 in [MPL-2.0.txt](MPL-2.0.txt).

To refresh the bundle, select an updated revision of [Mozilla’s preload list](https://github.com/mozilla-firefox/firefox/blob/main/security/manager/ssl/nsSTSPreloadList.inc) and run the generator from the repository root.

```sh
node tools/generate-hsts-preload.mjs <firefox-commit>
```
