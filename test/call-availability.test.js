const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./helpers/fakeMongo");
const { assessCallAvailability, makeCallAvailability } = require("../utils/callAvailability");

const NOW = 2_000_000;
const accepted = { status: "accepted", sessionId: "old-call", teacherId: "teacher", timestamp: NOW - 900_000 };
const setup = (call, sessions = [], beforeTransaction) => {
  let record = call;
  const snapshot = () => ({ exists: Boolean(record), data: () => record });
  const ref = { get: async () => snapshot() };
  const firestore = {
    collection: () => ({ doc: () => ref }),
    runTransaction: async (callback) => {
      if (beforeTransaction) record = beforeTransaction();
      return callback({ get: async () => snapshot(), set: (_, patch) => { record = { ...record, ...patch }; } });
    },
  };
  const db = createDb({ callSession: sessions });
  return {
    check: makeCallAvailability({ firestore, callSessions: db.collection("callSession"), now: () => NOW }),
    get record() { return record; },
  };
};

test("an expired ring cannot reserve a teacher indefinitely", async () => {
  const fixture = setup({ ...accepted, status: "ringing", timestamp: NOW - 110_000 });
  assert.equal((await fixture.check("teacher")).busy, false);
  assert.equal(fixture.record.status, "ended");
});

test("a fresh ring still protects the teacher from competing students", async () => {
  const fixture = setup({ ...accepted, status: "ringing", timestamp: NOW - 20_000 });
  assert.equal((await fixture.check("teacher")).busy, true);
  assert.equal(fixture.record.status, "ringing");
});

test("background launch time remains within the ninety-second ringing window", async () => {
  const fixture = setup({ ...accepted, status: "ringing", timestamp: NOW - 75_000 });
  assert.equal((await fixture.check("teacher")).busy, true);
});

test("a long healthy class remains busy based on its heartbeat", async () => {
  const fixture = setup(accepted, [{ sessionId: "old-call", teacherId: "teacher", startTime: 100, lastHeartbeatAt: NOW - 10_000 }]);
  assert.equal((await fixture.check("teacher")).busy, true);
  assert.equal(fixture.record.status, "accepted");
});

test("ended accounting releases an abandoned accepted call", async () => {
  const fixture = setup(accepted, [{ sessionId: "old-call", teacherId: "teacher", endTime: NOW - 1000 }]);
  assert.equal((await fixture.check("teacher")).busy, false);
  assert.equal(fixture.record.endedReason, "stale-session");
});

test("a recently accepted call has time to create its accounting record", () => {
  assert.equal(assessCallAvailability({ ...accepted, acceptedAt: NOW - 20_000 }, [], NOW).busy, true);
});

test("an old accepted call without accounting is released", async () => {
  const fixture = setup(accepted);
  assert.equal((await fixture.check("teacher")).busy, false);
});

test("abandoned accounting uses the same ten-minute threshold as the reaper", async () => {
  const fixture = setup(accepted, [{ sessionId: "old-call", teacherId: "teacher", lastHeartbeatAt: NOW - 601_000 }]);
  assert.equal((await fixture.check("teacher")).busy, false);
});

test("stale cleanup cannot end a new student's call", async () => {
  const replacement = { ...accepted, sessionId: "new-call", status: "ringing", timestamp: NOW };
  const fixture = setup(accepted, [], () => replacement);
  assert.equal((await fixture.check("teacher")).busy, true);
  assert.equal(fixture.record.sessionId, "new-call");
  assert.equal(fixture.record.status, "ringing");
});

test("a room student's fresh accounting keeps the host class active", async () => {
  const fixture = setup({ ...accepted, roomCallId: "old-call" }, [{ sessionId: "child-call", roomCallId: "old-call", teacherId: "teacher", lastHeartbeatAt: NOW }]);
  assert.equal((await fixture.check("teacher")).busy, true);
});
