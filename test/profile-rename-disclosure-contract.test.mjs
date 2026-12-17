// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { renderHtml } from "../dist/web/html.js";
import { renderPushNewPage } from "../dist/web/views/pushes.js";
import {
  renderConnectForm,
  renderSiteProfileRow,
  renderSiteProfileActions,
} from "../dist/web/views/site-profiles.js";
import { SITE_PROFILE_NAME } from "../dist/site-profiles.js";

test("manual site labels omit the scheme without changing connection URLs", () => {
  for (const scheme of ["https", "http"]) {
    const siteUrl = `${scheme}://test.local:8890/wordpress`;
    const row = { name: "local", siteUrl, state: "reconnect_required" };
    for (const context of [undefined, { profile: "", includeEnvs: true }]) {
      const markup = renderHtml(renderSiteProfileRow(row, context));
      assert.match(
        markup,
        /<small(?: class="cli-site-url")?>test\.local:8890\/wordpress<\/small>/,
      );
      assert.ok(markup.includes(encodeURIComponent(siteUrl)));
      assert.equal(row.siteUrl, siteUrl);
    }
  }
});

test("profile rename and destructive actions are hidden in one closed menu", () => {
  const row = {
    name: "example",
    siteUrl: "https://example.com",
    state: "connected",
  };
  const context = { profile: "hosting", includeEnvs: true };
  for (const view of [
    renderSiteProfileRow(row),
    renderSiteProfileRow(row, context),
    renderSiteProfileActions(row, context),
  ]) {
    const markup = renderHtml(view);
    assert.match(markup, /<details class="profile-menu">/);
    assert.match(markup, /More actions for example/);
    assert.match(markup, /<div class="profile-menu-popover">/);
    assert.match(
      markup,
      /<details class="profile-rename"><summary[^>]*>Rename<\/summary><form/,
    );
    assert.match(markup, /Save name/);
    assert.match(markup, />Disconnect<\/button>/);
    assert.doesNotMatch(markup, /<details[^>]*\sopen(?:\s|=|>)/);
    assert.match(markup, /site-profiles\/rename/);
    const menuStart = markup.indexOf('<details class="profile-menu">');
    const menuEnd = markup.lastIndexOf("</details>");
    assert.ok(menuStart >= 0 && menuEnd > menuStart);
    const menu = markup.slice(menuStart, menuEnd);
    assert.match(menu, />Disconnect<\/button>/);
  }
  assert.match(
    renderHtml(renderSiteProfileRow(row)),
    />Remove from list<\/button>/,
  );
  assert.match(
    renderHtml(renderSiteProfileRow(row)),
    /To add it again, use Connect/,
  );
  assert.doesNotMatch(
    renderHtml(renderSiteProfileActions(row, context)),
    /site-profiles\/remove/,
  );
});

test("every name field's pattern is one the browser applies, and it is the server's rule", () => {
  // A browser compiles `pattern` with the `v` flag and silently drops the check
  // when that fails, so a rule it cannot compile is no rule at all.
  const forms = {
    rename: renderSiteProfileRow({
      name: "example",
      siteUrl: "https://example.com",
      state: "connected",
    }),
    connect: renderConnectForm(true, true, true),
    push: renderPushNewPage({
      profile: "account",
      siteId: "site",
      siteLabel: "Site",
      envs: [
        { id: "live", name: "Live", primaryDomain: "example.test" },
        { id: "test", name: "Test", primaryDomain: "test.example.test" },
      ],
      sourceEnvId: "test",
      targetEnvId: "live",
    }),
  };
  for (const [form, view] of Object.entries(forms)) {
    const patterns = [...renderHtml(view).matchAll(/ pattern="([^"]*)"/g)].map(
      (match) => match[1].replaceAll("&amp;", "&"),
    );
    assert.ok(patterns.length > 0, `${form} has a name pattern`);
    for (const pattern of patterns) {
      const compiled = new RegExp(`^(?:${pattern})$`, "v");
      for (const name of [
        "a",
        "example.com",
        "my_site-2",
        "A".repeat(64),
        "",
        "-leading",
        ".leading",
        "has space",
        "slash/name",
        "A".repeat(65),
      ])
        assert.equal(
          compiled.test(name),
          SITE_PROFILE_NAME.test(name),
          `${form}: ${JSON.stringify(name)}`,
        );
    }
  }
});
