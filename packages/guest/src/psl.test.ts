import test from "node:test";
import assert from "node:assert/strict";

import { PSL_EXACT, PSL_EXCEPTION, PSL_WILDCARD } from "./generated/public-suffixes.js";
import { publicSuffixLength, registrableDomain, sameSiteHost, siteOfUrl } from "./psl.js";

void test("registrableDomain uses the public suffix, not the last two labels", () => {
  assert.equal(registrableDomain("a.example.co.uk"), "example.co.uk");
  assert.equal(registrableDomain("www.example.com"), "example.com");
  assert.equal(registrableDomain("example.com"), "example.com");
  // A host that IS a public suffix has no registrable parent.
  assert.equal(registrableDomain("com"), "com");
});

void test("sameSiteHost separates hosts under a multi-label public suffix", () => {
  assert.equal(sameSiteHost("a.example.co.uk", "b.example.co.uk"), true);
  assert.equal(sameSiteHost("a.example.com", "b.other.com"), false);
});

void test("sameSiteHost honours PSL wildcard and exception rules", () => {
  // `*.ck`: `foo.ck` is a public suffix, so `a.foo.ck` is its own site.
  assert.equal(registrableDomain("a.foo.ck"), "a.foo.ck");
  assert.equal(sameSiteHost("a.foo.ck", "b.foo.ck"), false);
  assert.equal(sameSiteHost("a.foo.ck", "www.a.foo.ck"), true);
  // `!city.kawasaki.jp` carves the registrable domain out of `*.kawasaki.jp`.
  assert.equal(registrableDomain("a.city.kawasaki.jp"), "city.kawasaki.jp");
  assert.equal(sameSiteHost("a.city.kawasaki.jp", "b.city.kawasaki.jp"), true);
});

void test("publicSuffixLength covers unknown TLDs and IPs", () => {
  assert.equal(publicSuffixLength("example.unknown-tld"), 1);
  assert.equal(publicSuffixLength("127.0.0.1"), 0);
  assert.equal(registrableDomain("127.0.0.1"), "127.0.0.1");
  assert.equal(sameSiteHost("127.0.0.1", "127.0.0.2"), false);
});

void test("siteOfUrl keeps the scheme and drops ports/paths", () => {
  assert.equal(siteOfUrl("https://a.example.co.uk:8443/x"), "https://example.co.uk");
  assert.equal(siteOfUrl("data:text/plain,x"), null);
});

void test("generated suffix tables remain sorted and lookups agree with set membership after eviction", () => {
  const exact = new Set(PSL_EXACT), wild = new Set(PSL_WILDCARD), exceptions = new Set(PSL_EXCEPTION);
  for (const rules of [PSL_EXACT, PSL_WILDCARD, PSL_EXCEPTION]) {
    assert.deepEqual(rules, [...rules].sort());
    for (const rule of rules) {
      const name = rule.startsWith("!") ? rule.slice(1) : rule;
      const host = "site." + name;
      const labels = host.split(".");
      let expected = 1;
      for (let i = 0; i < labels.length; i++) {
        const value = labels.slice(i).join(".");
        if (exceptions.has("!" + value)) {
          expected = labels.length - i - 1;
          break;
        }
        if (exact.has(value) || wild.has(labels.slice(i + 1).join("."))) {
          expected = labels.length - i;
          break;
        }
      }
      assert.equal(publicSuffixLength(host), expected, host);
      assert.equal(registrableDomain(host), labels.slice(-expected - 1).join("."), host);
    }
  }
});
