const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./helpers/fakeMongo");
const makeCallRoutes = require("../routes/calls");
const { sendPush, ANDROID_CHANNEL_ID, INCOMING_CALL_CHANNEL_ID } = require("../utils/push");
const { RING_TIMEOUT_MS } = require("../utils/callConstants");

const setup = (initial = {}) => {
  let current = { sessionId: "request-1", receiverId: "teacher", studentId: "student", status: "ringing", timestamp: Date.now(), ...initial };
  const messages = [];
  const db = createDb({
    userCollection: [{ uid: "student", displayName: "Student" }, { uid: "teacher", role: "teacher", FCMToken: "test-device-token" }],
    chatCollection: [{ _id: "student", chats: [{ receiverId: "teacher", chatId: "chat" }] }],
  });
  // The shared fake JSON-clones Dates into strings. Restore Date comparison
  // for this collection so the real throttle query is exercised accurately.
  const rings = db.collection("callRings");
  rings.findOne = async ({ createdAt, ...filter }) => {
    const records = await rings.find(filter).toArray();
    return records.find((record) => new Date(record.createdAt) > createdAt.$gt) || null;
  };
  const admin = {
    firestore: () => ({ collection: () => ({ doc: () => ({ get: async () => ({ exists: Boolean(current), data: () => current }) }) }) }),
    messaging: () => ({ send: async (message) => { messages.push(message); return "sent"; } }),
  };
  const router = makeCallRoutes({
    databaseinmongo: db, admin,
    userCollection: db.collection("userCollection"), activepackages: db.collection("activePackages"),
    studyRooms: db.collection("studyRooms"), courses: db.collection("courses"),
  });
  const handle = router.stack.find((layer) => layer.route?.path === "/api/calls/ring").route.stack[0].handle;
  const ring = async (sessionId = "request-1") => {
    const response = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handle({ auth: { uid: "student" }, body: { studentId: "student", teacherId: "teacher", sessionId } }, response);
    return response;
  };
  return { messages, ring, admin, setCall: (call) => { current = call; } };
};

test("incoming class pushes target the precise receive screen and expire with the call", async () => {
  const fixture = setup();
  assert.equal((await fixture.ring()).body.sent, true);
  const message = fixture.messages[0];
  assert.equal(message.data.sessionId, "request-1");
  assert.equal(message.data.receiverId, "teacher");
  assert.equal(message.data.path, "/chat?incomingCall=request-1");
  assert.equal(message.android.notification.channelId, INCOMING_CALL_CHANNEL_ID);
  assert.equal(message.android.notification.priority, "max");
  assert.ok(message.android.ttl > 0 && message.android.ttl <= RING_TIMEOUT_MS);
  assert.ok(Number(message.apns.headers["apns-expiration"]) > Date.now() / 1000);
});

test("an ended or expired class does not ring a teacher's phone", async () => {
  for (const call of [{ status: "ended" }, { timestamp: Date.now() - RING_TIMEOUT_MS - 1000 }]) {
    const fixture = setup(call);
    assert.equal((await fixture.ring()).statusCode, 409);
    assert.equal(fixture.messages.length, 0);
  }
});

test("a stale request cannot notify a teacher about a different student's session", async () => {
  const fixture = setup({ sessionId: "new-session", studentId: "someone-else" });
  assert.equal((await fixture.ring()).statusCode, 409);
  assert.equal(fixture.messages.length, 0);
});

test("retries are deduplicated per session without swallowing a new class notification", async () => {
  const fixture = setup();
  await fixture.ring();
  assert.equal((await fixture.ring()).body.throttled, true);
  fixture.setCall({ sessionId: "request-2", receiverId: "teacher", studentId: "student", status: "ringing", timestamp: Date.now() });
  assert.equal((await fixture.ring("request-2")).body.sent, true);
  assert.equal(fixture.messages.length, 2);
});

test("chat notifications keep their ordinary channel and delivery options", async () => {
  const fixture = setup();
  await sendPush(fixture.admin, "test-device-token", { title: "Message", body: "Hello" });
  const message = fixture.messages[0];
  assert.equal(message.android.notification.channelId, ANDROID_CHANNEL_ID);
  assert.equal(message.android.ttl, undefined);
  assert.equal(message.apns.headers, undefined);
});
