import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquire, holder, lockPath, mine, nodeCmdline, REMOTE_STALE_MS, reclaim, release, waitFree } from "../src/lock.ts";

const session = () => join(mkdtempSync(join(tmpdir(), "pibg-")), "s.jsonl");

test("acquire, re-acquire, release", () => {
	const f = session();
	assert.deepEqual(acquire(f, "tui"), { ok: true });
	assert.deepEqual(acquire(f, "tui"), { ok: true });
	assert.equal(holder(f)?.pid, process.pid);
	release(f);
	assert.equal(existsSync(lockPath(f)), false);
});

test("a dead holder's lock is reclaimed", () => {
	const f = session();
	writeFileSync(lockPath(f), JSON.stringify({ pid: 2 ** 22 - 1, host: hostname(), role: "bg", startedAt: "" }));
	assert.deepEqual(acquire(f, "tui"), { ok: true });
});

test("a live holder blocks; waitFree resolves when it exits", async () => {
	const f = session();
	const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},800)"]);
	await new Promise((r) => setTimeout(r, 100));
	writeFileSync(lockPath(f), JSON.stringify({ pid: child.pid, host: hostname(), role: "bg", startedAt: "" }));
	const r = acquire(f, "tui");
	assert.equal(r.ok, false);
	assert.equal(!r.ok && r.heldBy.pid, child.pid);
	assert.equal(await waitFree(f, 50), false);
	assert.equal(await waitFree(f, 5000), true);
});

test("a live pid that isn't node/pi doesn't hold the lock", () => {
	const f = session();
	const child = spawn("sleep", ["5"]);
	writeFileSync(lockPath(f), JSON.stringify({ pid: child.pid, host: hostname(), role: "bg", startedAt: "" }));
	assert.deepEqual(acquire(f, "tui"), { ok: true });
	child.kill();
});

test("reclaiming a dead holder's lock never removes a lock someone took meanwhile", () => {
	const f = session();
	const dead = JSON.stringify({ pid: 2 ** 22 - 1, host: hostname(), role: "bg", startedAt: "" });
	writeFileSync(lockPath(f), dead);
	// Another process reclaimed it first and took the lock; this one acts on what it read before.
	writeFileSync(lockPath(f), JSON.stringify({ pid: process.pid, host: hostname(), role: "tui", startedAt: "" }));
	reclaim(f, dead);
	assert.equal(holder(f)?.pid, process.pid);
	writeFileSync(lockPath(f), dead);
	reclaim(f, dead);
	assert.equal(existsSync(lockPath(f)), false);
	assert.equal(existsSync(`${lockPath(f)}.reclaim`), false);
});

test("a reclaim mutex left by a crashed process is cleared after 5s", () => {
	const f = session();
	const dead = JSON.stringify({ pid: 2 ** 22 - 1, host: hostname(), role: "bg", startedAt: "" });
	writeFileSync(lockPath(f), dead);
	writeFileSync(`${lockPath(f)}.reclaim`, "1");
	utimesSync(`${lockPath(f)}.reclaim`, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
	assert.deepEqual(acquire(f, "tui"), { ok: true });
});

test("mine recognizes only this process's lock", () => {
	const f = session();
	acquire(f, "tui");
	assert.equal(mine(holder(f)), true);
	assert.equal(mine({ pid: process.pid, host: "elsewhere", role: "tui", startedAt: "" }), false);
	assert.equal(mine(undefined), false);
	release(f);
});

test("nodeCmdline: argv[0] of /proc/<pid>/cmdline names node or pi", () => {
	assert.equal(nodeCmdline("/usr/local/bin/node\0/x/runner.ts\0--session\0f\0"), true);
	assert.equal(nodeCmdline("pi\0--mode\0rpc\0"), true);
	assert.equal(nodeCmdline("/usr/bin/bash\0-c\0node x\0"), false); // node only in a later arg
	assert.equal(nodeCmdline(""), false);
});

test("a dead holder's lock under this Mac's other name is cleared", { skip: process.platform !== "darwin" && "macOS only" }, () => {
	const f = session();
	const name = execFileSync("scutil", ["--get", "LocalHostName"], { encoding: "utf8" }).trim();
	writeFileSync(lockPath(f), JSON.stringify({ pid: 2 ** 22 - 1, host: `${name}.local`, role: "tui", startedAt: "" }));
	assert.equal(holder(f), undefined);
	assert.deepEqual(acquire(f, "tui"), { ok: true });
	assert.equal(JSON.parse(readFileSync(lockPath(f), "utf8")).host, name);
	release(f);
});

test("a fresh lock from another host blocks acquire", () => {
	const f = session();
	const remote = { pid: 148, host: "tau-other-pod", role: "tui" as const, startedAt: new Date().toISOString() };
	writeFileSync(lockPath(f), JSON.stringify(remote));
	assert.deepEqual(acquire(f, "tui"), { ok: false, heldBy: remote });
});

test("a stale lock from another host is automatically reclaimed", () => {
	const f = session();
	const remote = { pid: 148, host: "tau-old-pod", role: "tui" as const, startedAt: "2026-12-23T00:00:00.000Z" };
	writeFileSync(lockPath(f), JSON.stringify(remote));
	const past = new Date(Date.now() - REMOTE_STALE_MS - 1_000);
	utimesSync(lockPath(f), past, past);
	assert.equal(holder(f), undefined);
	assert.deepEqual(acquire(f, "tui"), { ok: true });
	release(f);
});

test("reclaim does not delete a remote lock whose mtime was refreshed by a heartbeat", () => {
	const f = session();
	const remote = JSON.stringify({ pid: 148, host: "tau-other-pod", role: "tui", startedAt: "2026-12-23T00:00:00.000Z" });
	writeFileSync(lockPath(f), remote);
	const stale = new Date(Date.now() - REMOTE_STALE_MS - 1_000);
	utimesSync(lockPath(f), stale, stale);
	const seenMtimeMs = statSync(lockPath(f)).mtimeMs;
	// A heartbeat arrives before reclaim acquires the mutex.
	const fresh = new Date();
	utimesSync(lockPath(f), fresh, fresh);
	reclaim(f, remote, seenMtimeMs);
	assert.equal(existsSync(lockPath(f)), true);
	assert.equal(holder(f)?.pid, 148);
});

test("acquire heartbeats lock mtime and release stops it", async () => {
	const f = session();
	assert.deepEqual(acquire(f, "tui", 25), { ok: true });
	const past = new Date(Date.now() - 60_000);
	utimesSync(lockPath(f), past, past);
	await new Promise((r) => setTimeout(r, 80));
	assert.ok(Date.now() - statSync(lockPath(f)).mtimeMs < 5_000);
	release(f);
	// Re-write a lock owned by this process with an old mtime and verify the stopped heartbeat no longer touches it.
	writeFileSync(lockPath(f), JSON.stringify({ pid: process.pid, host: hostname(), role: "tui", startedAt: "" }));
	utimesSync(lockPath(f), past, past);
	const stoppedMtime = statSync(lockPath(f)).mtimeMs;
	await new Promise((r) => setTimeout(r, 80));
	assert.equal(statSync(lockPath(f)).mtimeMs, stoppedMtime);
	release(f);
});
