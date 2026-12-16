import assert from "node:assert/strict"
import { test } from "node:test"

import { isTrustedHost, resolveInput, searchQuery, siteOf } from "../src/main/omnibox.ts"

test("address bar: URLs, bare hosts and searches", () => {
  assert.equal(resolveInput("https://example.com/a", "google"), "https://example.com/a")
  assert.equal(resolveInput("example.com", "google"), "https://example.com")
  assert.equal(resolveInput("example.com:8080/x", "google"), "https://example.com:8080/x")
  assert.equal(resolveInput("localhost:3000", "google"), "http://localhost:3000")
  assert.equal(resolveInput("127.0.0.1:5173/app", "google"), "http://127.0.0.1:5173/app")
  assert.equal(resolveInput("rust ownership", "bing"), "https://www.bing.com/search?q=rust%20ownership")
  assert.equal(resolveInput("hello", "duckduckgo"), "https://duckduckgo.com/?q=hello")
  assert.equal(resolveInput("", "google"), "sovereign://app/newtab.html")
})

test("address bar: dangerous schemes become searches", () => {
  assert.match(resolveInput("javascript:alert(1)", "google"), /^https:\/\/www\.google\.com\/search\?q=/)
  assert.match(resolveInput("chrome://settings", "google"), /^https:\/\/www\.google\.com\/search\?q=/)
})

test("search pages are recognised for Truth Lens", () => {
  assert.deepEqual(searchQuery("https://www.google.com/search?q=rust+book"), { engine: "google", q: "rust book" })
  assert.deepEqual(searchQuery("https://www.bing.com/search?q=x&rdr=1"), { engine: "bing", q: "x" })
  assert.equal(searchQuery("https://www.google.com/maps?q=x"), null)
  assert.equal(searchQuery("https://evil.com/search?q=x"), null)
})

test("trusted hosts include subdomains but never bare TLDs", () => {
  const t = new Set(["rust-lang.org"])
  assert.ok(isTrustedHost("doc.rust-lang.org", t))
  assert.ok(isTrustedHost("www.rust-lang.org", t))
  assert.ok(!isTrustedHost("rust-lang.org.evil.com", t))
  assert.ok(!isTrustedHost("example.org", new Set(["org"])))
})

test("subscription site matching", () => {
  assert.equal(siteOf("https://www.nytimes.com/account"), "nytimes.com")
  assert.equal(siteOf("https://myaccount.bbc.co.uk/x"), "bbc.co.uk")
})
