// =============================================================================
// websearch result filter — which hrefs on a SERP are results, which are the
// search engine talking about itself.
//
// Regression (2026-12-30 pack): a naive scrape returned the ICP/备案 footer and
// go.microsoft.com redirect as "results" — all three searches answered with 4
// registry links — so the model kept searching and burned the turn budget.
// The first version of the filter then over-corrected: it dropped every
// *.google.com / *.bing.com host, so a "Google Cloud docs" query returned
// nothing. The rule has to be host AND path: engine entry points are chrome,
// product/documentation subdomains are results.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { isSearchChromeUrl } from "../src/tools/builtin-tools.js";

test("SERP chrome: registry footers, engine entry points, redirects, assets", () => {
  const chrome = [
    "http://go.microsoft.com/fwlink/?LinkID=617350",
    "https://beian.miit.gov.cn/",
    "https://dxzhgl.miit.gov.cn/",
    "https://beian.mps.gov.cn/",
    "https://www.gstatic.com/images/branding/googlelogo/1x/logo.png",
    "https://www.bing.com/search?q=%E5%A2%A8%E6%A2%85",
    "https://cn.bing.com/search?q=%E5%A2%A8%E6%A2%85&FORM=BESBTB",
    "https://bing.com/search?q=x",
    "https://www.bing.com/ck/a?!&&p=abc",
    "https://www.google.com/search?q=%E5%A2%A8%E6%A2%85",
    "https://google.com/search?q=x",
    "https://www.google.co.jp/search?q=x",
    "https://www.google.com/url?q=https://example.com/a&sa=U",
    "https://html.duckduckgo.com/html/?q=x",
    "https://lite.duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com",
  ];
  for (const url of chrome) assert.equal(isSearchChromeUrl(url), true, `must be chrome: ${url}`);
});

test("real results survive — including engine product/documentation subdomains", () => {
  const results = [
    // The over-correction this test exists for: these are results, not chrome.
    "https://cloud.google.com/run/docs/quickstarts",
    "https://developers.google.com/analytics/devguides",
    "https://console.cloud.google.com/billing",
    "https://learn.microsoft.com/en-us/azure/aks/",
    // A product page on the engine's own domain is still a page, not a SERP.
    "https://www.bing.com/maps?where=x",
    "https://www.google.com/maps/place/%E6%A2%85",
    // Ordinary results.
    "https://baike.baidu.com/item/%E5%A2%A8%E6%A2%85/22403344",
    "https://music.163.com/#/song?id=35984914",
    "https://example.com/search?q=not-an-engine",
  ];
  for (const url of results) assert.equal(isSearchChromeUrl(url), false, `must be a result: ${url}`);
});

test("relative, tracking and malformed hrefs are never results", () => {
  for (const url of ["", "/search?q=x", "javascript:void(0)", "not a url", "#", "//cdn.example.com/a.js"]) {
    assert.equal(isSearchChromeUrl(url), true, `must be chrome: ${url}`);
  }
});
