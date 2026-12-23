import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const generator = fileURLToPath(new URL("./generate-preset-from-issue.mjs", import.meta.url));
const requiredFields = {
  "Domain (no protocol)": "votes.example",
  "Preset ID": "votesite:example",
  "VoteSite key (siteKey)": "Example",
  "Display name (displayName)": "Example",
  "ServiceSite (required)": "Example",
};

function generate(t, fields, { kind = "votesite", existing = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "preset-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(existing)) {
    const file = join(cwd, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  const defaults = kind === "votesite" ? requiredFields : {};
  const body = Object.entries({ ...defaults, ...fields })
    .map(([name, value]) => `### ${name}\n\n${value}`)
    .join("\n\n");
  const result = spawnSync(process.execPath, [generator], {
    cwd,
    env: { ISSUE_NUMBER: "1", ISSUE_BODY: body, PRESET_KIND: kind },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  return { result, cwd };
}

function readPreset({ result, cwd }) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(readFileSync(join(cwd, "presets/votesites/votes_example.meta.json"), "utf8"));
}

function assertRejected(t, fields, error, options) {
  const { result, cwd } = generate(t, fields, options);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, error);

  const files = readdirSync(cwd, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const existing = Object.entries(options?.existing ?? {});
  assert.deepEqual(files.sort(), existing.map(([name]) => join(cwd, name)).sort());
  for (const [name, contents] of existing) {
    assert.equal(readFileSync(join(cwd, name), "utf8"), contents);
  }
}

test("omits blank issue-form values from VoteSite metadata", (t) => {
  const preset = readPreset(generate(t, {
    "Extra domains (comma separated)": "_No response_",
    "Default VoteURL placeholder": "No response",
    "VoteDelay (optional)": "_No response_",
    "WaitUntilVoteDelay (optional)": "",
    "VoteDelayDaily (optional)": "_No response_",
    "VoteDelayDailyHour (optional)": "_No response_",
  }));
  assert.deepEqual(preset.match.domains, ["votes.example"]);
  assert.equal(preset.placeholders.voteURL.default, "VOTEURL");
  for (const key of ["voteDelay", "waitUntilVoteDelay", "voteDelayDaily", "voteDelayDailyHour"]) {
    assert.equal(preset.placeholders[key].default, "");
  }
});

test("keeps populated VoteSite options and similar text", (t) => {
  const preset = readPreset(generate(t, {
    "Domain (no protocol)": " HTTPS://WWW.Votes.Example/vote ",
    "Extra domains (comma separated)": "https://www.alt.example/path, , votes.example, WWW.ALT.EXAMPLE.,",
    "Default VoteURL placeholder": "https://votes.example/vote",
    "Display name (displayName)": "_No response_ example",
    "VoteDelay (optional)": "720",
    "WaitUntilVoteDelay (optional)": "False",
    "VoteDelayDaily (optional)": "True",
    "VoteDelayDailyHour (optional)": "0",
  }));
  assert.deepEqual(preset.match.domains, ["votes.example", "alt.example"]);
  assert.equal(preset.display.name, "_No response_ example (generic)");
  assert.equal(preset.placeholders.voteURL.default, "https://votes.example/vote");
  assert.equal(preset.placeholders.voteDelay.default, "720");
  assert.equal(preset.placeholders.waitUntilVoteDelay.default, "false");
  assert.equal(preset.placeholders.voteDelayDaily.default, "true");
  assert.equal(preset.placeholders.voteDelayDailyHour.default, "0");
});

test("rejects the blank sentinel in a required field", (t) => {
  assertRejected(t, { "ServiceSite (required)": "_No response_" }, /Error: serviceSite is required/);
});

test("preserves supported delay defaults and the reset hour of 23", (t) => {
  const interval = readPreset(generate(t, {
    "VoteDelay (optional)": "1d 2h",
    "VoteDelayDaily (optional)": "False",
    "WaitUntilVoteDelay (optional)": "True",
  }));
  assert.equal(interval.placeholders.voteDelay.default, "1d 2h");
  assert.equal(interval.placeholders.voteDelayDaily.default, "false");
  assert.equal(interval.placeholders.waitUntilVoteDelay.default, "true");

  const daily = readPreset(generate(t, { "VoteDelayDaily (optional)": "True" }));
  assert.equal(daily.placeholders.voteDelayDaily.default, "true");
  assert.equal(daily.placeholders.voteDelayDailyHour.default, "");

  const hourOnly = readPreset(generate(t, { "VoteDelayDailyHour (optional)": "23" }));
  assert.equal(hourOnly.placeholders.voteDelayDaily.default, "");
  assert.equal(hourOnly.placeholders.voteDelayDailyHour.default, "23");
});

for (const hour of ["-1", "24", "2.5", "tomorrow", "99999999999999999999"]) {
  test(`rejects invalid reset hour ${hour}`, (t) => {
    assertRejected(t, {
      "VoteDelayDaily (optional)": "true",
      "VoteDelayDailyHour (optional)": hour,
    }, /VoteDelayDailyHour must be a whole number from 0 to 23/);
  });
}

for (const field of ["WaitUntilVoteDelay", "VoteDelayDaily"]) {
  test(`rejects a malformed ${field} default`, (t) => {
    assertRejected(t, { [`${field} (optional)`]: "yes" }, new RegExp(`${field} must be true or false`));
  });
}

test("rejects a reset hour when the daily reset is explicitly disabled", (t) => {
  assertRejected(t, {
    "VoteDelayDaily (optional)": "False",
    "VoteDelayDailyHour (optional)": "0",
  }, /VoteDelayDailyHour cannot be set when VoteDelayDaily is false/);
});

for (const domain of [
  "bad host.example", "bad_host.example", "bad..example", "-bad.example", "bad-.example",
  "votes.example:8080", "*.example", `${"a".repeat(64)}.example`,
  Array(5).fill("a".repeat(60)).join("."), "https:///vote",
]) {
  test(`rejects invalid primary hostname ${JSON.stringify(domain)}`, (t) => {
    assertRejected(t, { "Domain (no protocol)": domain }, /Domain .*valid hostname/);
  });
}

test("rejects a placeholder mixed into the extra domains", (t) => {
  assertRejected(t, {
    "Extra domains (comma separated)": "alt.example, _No response_",
  }, /Extra domains .*valid hostname/);
});

test("rejects a duplicate preset ID under a different filename", (t) => {
  assertRejected(t, {}, /Duplicate preset ID: votesite:example/, {
    existing: {
      "presets/votesites/another-site.meta.json": JSON.stringify({ id: "votesite:example" }),
    },
  });
});

test("rejects the primary hostname if it already belongs to an existing alias", (t) => {
  assertRejected(t, {}, /Domain votes.example is already used by votesite:another/, {
    existing: {
      "presets/votesites/another-site.meta.json": JSON.stringify({
        id: "votesite:another", match: { domains: ["another.example", "WWW.Votes.Example."] },
      }),
    },
  });
});

test("checks the registry's bundle IDs when generating a preset", (t) => {
  assertRejected(t, {}, /Duplicate preset ID: votesite:example/, {
    existing: {
      "bundles/example.bundle.json": JSON.stringify({ id: "votesite:example" }),
    },
  });
});

test("rejects an extra hostname if it already belongs to another preset", (t) => {
  assertRejected(t, {
    "Extra domains (comma separated)": "https://www.another.example/vote",
  }, /Domain another.example is already used by votesite:another/, {
    existing: {
      "presets/votesites/another-site.meta.json": JSON.stringify({
        id: "votesite:another", match: { domains: ["another.example"] },
      }),
    },
  });
});

test("preserves an existing file at the generated VoteSite path", (t) => {
  assertRejected(t, {}, /Preset file already exists: .*votes_example\.meta\.json/, {
    existing: {
      "presets/votesites/votes_example.meta.json": JSON.stringify({ id: "votesite:another" }),
    },
  });
});

const rewardFields = {
  "Preset ID": "reward:inline:example",
  "Display name": "Example reward",
  "Reward type": "Commands",
  "Default lines (one per line)": "eco give %player% 500\ncrate give %player% vote 1",
};

test("preserves valid reward output", (t) => {
  const { result, cwd } = generate(t, rewardFields, { kind: "reward" });
  assert.equal(result.status, 0, result.stderr);
  const meta = JSON.parse(readFileSync(join(cwd, "presets/rewards/reward_inline_example.meta.json"), "utf8"));
  assert.equal(meta.placeholders.commands.default, rewardFields["Default lines (one per line)"]);
  assert.equal(readFileSync(join(cwd, meta.fragments[0].path), "utf8"), "Commands:\n<commandsBlock>\n");
});

test("rejects an existing reward ID under a different filename", (t) => {
  assertRejected(t, rewardFields, /Duplicate preset ID: reward:inline:example/, {
    kind: "reward",
    existing: {
      "presets/rewards/another-reward.meta.json": JSON.stringify({ id: "reward:inline:example" }),
    },
  });
});

test("preserves an existing reward fragment without writing new metadata", (t) => {
  assertRejected(t, rewardFields, /Preset file already exists: .*reward_inline_example\.rewardblock\.yml/, {
    kind: "reward",
    existing: {
      "presets/rewards/reward_inline_example.rewardblock.yml": "Messages:\n<messagesBlock>\n",
    },
  });
});
