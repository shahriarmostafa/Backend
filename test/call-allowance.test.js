const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./helpers/fakeMongo");
const makeCallRoutes = require("../routes/calls");
const { getCallRemainingMs, getCallCreditForSeconds } = require("../utils/moneyHelpers");

const NOW = 2_000_000;
const setup = (sessions = [], credit = 1) => {
  const db = createDb({
    userCollection: [{ uid: "student", role: "student" }, { uid: "teacher", role: "teacher" }],
    chatCollection: [{ _id: "student", chats: [{ receiverId: "teacher", chatId: "chat" }] }],
    activePackages: [{ uid: "student", credit }],
    callSession: sessions,
  });
  const router = makeCallRoutes({
    databaseinmongo: db,
    userCollection: db.collection("userCollection"), activepackages: db.collection("activePackages"),
    studyRooms: db.collection("studyRooms"), courses: db.collection("courses"),
  });
  const handle = router.stack.find((layer) => layer.route?.path === "/start-call").route.stack[0].handle;
  const start = async (uid = "student") => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handle({ auth: { uid }, body: { sessionId: "class", studentId: "student", teacherId: "teacher" } }, res);
    return res;
  };
  return { db, start };
};

test("the last credit covers a full server-billed block before the automatic cutoff", () => {
  const session = { startTime: NOW, creditRate: 1 };
  const delay = getCallRemainingMs(session, 1, NOW + 300);
  assert.equal(delay, 9700);
  const seconds = Math.floor(((NOW + 300 + delay) - session.startTime) / 1000);
  assert.equal(1 - getCallCreditForSeconds(seconds, 1), 0);
});

test("new direct-class accounting returns its server allowance", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const fixture = setup();
  const res = await fixture.start();
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.remainingMs, 10_000);
});

test("reopening a class uses its original billing start and current balance", async (t) => {
  t.mock.method(Date, "now", () => NOW);
  const fixture = setup([{ sessionId: "class", studentId: "student", teacherId: "teacher", startTime: NOW - 6500, creditRate: 1 }]);
  assert.equal((await fixture.start()).body.remainingMs, 3500);
  await fixture.db.collection("activePackages").updateOne({ uid: "student" }, { $inc: { credit: 2 } });
  assert.equal((await fixture.start()).body.remainingMs, 23_500);
  assert.equal(fixture.db.collection("callSession")._all().length, 1);
});

test("zero balance and already-ended classes have no remaining allowance", () => {
  assert.equal(getCallRemainingMs({ startTime: NOW }, 0, NOW), 0);
  assert.equal(getCallRemainingMs({ startTime: NOW, endTime: NOW + 1000 }, 100, NOW + 2000), 0);
});

test("a different account cannot read or reset a class's allowance", async () => {
  const fixture = setup([{ sessionId: "class", studentId: "student", teacherId: "teacher", startTime: NOW }]);
  const res = await fixture.start("stranger");
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.remainingMs, undefined);
});
