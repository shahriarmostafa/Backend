const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./helpers/fakeMongo");
const makePaymentRoutes = require("../routes/payment");

// Mongo rejects a second document with the same _id; the shared fake does not,
// and that rejection is exactly what makes a payment claim once-only.
const withUniqueIds = (collection) => {
  const insertOne = collection.insertOne.bind(collection);
  collection.insertOne = async (doc) => {
    if (doc._id !== undefined && (await collection.findOne({ _id: doc._id }))) {
      const error = new Error("duplicate key");
      error.code = 11000;
      throw error;
    }
    return insertOne(doc);
  };
  return collection;
};

const ORDER = "SP-order-1";
const paidResult = (overrides = {}) => [
  {
    sp_code: "1000",
    sp_message: "Success",
    value1: JSON.stringify({
      paymentType: "extension",
      uid: "student-1",
      displayName: "Student",
      packageName: "Credit Pack",
      price: 300,
      credit: 500,
      durationDays: 24,
      category: "school",
      type: "bangla_medium",
      isUnlimited: true,
    }),
    ...overrides,
  },
];

const setup = (verifyResult = paidResult()) => {
  const db = createDb({
    activePackages: [{ uid: "student-1", credit: 100, totalCredit: 100, price: 50, expiryDate: new Date(Date.now() + 86400000).toISOString() }],
  });
  const shurjopay = {
    verifyPayment: (orderId, callback) => setImmediate(() => callback(verifyResult)),
  };
  const router = makePaymentRoutes({
    activepackages: db.collection("activePackages"),
    subscriptions: withUniqueIds(db.collection("subscriptions")),
    userCollection: db.collection("userCollection"),
    referrals: db.collection("referrals"),
    packages: db.collection("packages"),
    creditPrices: db.collection("creditPrices"),
    shurjopay,
  });
  const handler = (method, path) =>
    router.stack.find((layer) => layer.route?.path === path && layer.route.methods[method]).route.stack[0].handle;
  return { db, handler };
};

const call = async (handle, req) => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  await handle({ isOwner: async () => false, body: {}, query: {}, params: {}, ...req }, res);
  return res;
};

test("a paid order is granted once even when its callback arrives twice at once", async () => {
  const { db, handler } = setup();
  const ipn = handler("get", "/ipn");
  await Promise.all([call(ipn, { query: { order_id: ORDER } }), call(ipn, { query: { order_id: ORDER } })]);
  const [pkg] = db.collection("activePackages")._all();
  assert.equal(pkg.credit, 600, "500 credit added exactly once");
});

test("the app's own check after checkout grants a paid order the callback missed, once", async () => {
  const { db, handler } = setup();
  const status = handler("get", "/api/payments/:orderId/status");
  const first = await call(status, { auth: { uid: "student-1" }, params: { orderId: ORDER } });
  assert.equal(first.body.status, "success");
  await call(handler("get", "/ipn"), { query: { order_id: ORDER } });
  assert.equal(db.collection("activePackages")._all()[0].credit, 600);
});

test("someone else's order cannot be checked or applied", async () => {
  const { db, handler } = setup();
  const res = await call(handler("get", "/api/payments/:orderId/status"), {
    auth: { uid: "another-student" },
    params: { orderId: ORDER },
  });
  assert.equal(res.statusCode, 403);
  assert.equal(db.collection("activePackages")._all()[0].credit, 100);
});

test("a cancelled checkout is reported as cancelled, not success", async () => {
  const { db, handler } = setup(paidResult({ sp_code: "1002", sp_message: "Cancelled" }));
  const res = await call(handler("get", "/api/payments/:orderId/status"), {
    auth: { uid: "student-1" },
    params: { orderId: ORDER },
  });
  assert.equal(res.body.status, "cancelled");
  assert.equal(db.collection("activePackages")._all()[0].credit, 100);
});

test("a new paid package preserves the last valid credit and time exactly once", async () => {
  const metadata = JSON.parse(paidResult()[0].value1);
  metadata.paymentType = "new-package";
  metadata.packageName = "Next Package";
  const { db, handler } = setup(paidResult({ value1: JSON.stringify(metadata) }));
  const expiry = new Date(Date.now() + 86400000).toISOString();
  await db.collection("activePackages").updateOne({ uid: "student-1" }, { $set: { credit: 1, isActive: true, category: "school", type: "bangla_medium", expiryDate: expiry } });
  const ipn = handler("get", "/ipn");
  await call(ipn, { query: { order_id: ORDER } });
  await call(ipn, { query: { order_id: ORDER } });
  const pkg = db.collection("activePackages")._all()[0];
  assert.equal(pkg.credit, 501);
  assert.equal(pkg.packageName, "Next Package");
  assert.equal(new Date(pkg.expiryDate).getTime(), new Date(expiry).getTime() + 24 * 3600000);
});

test("a new package does not restore expired credits", async () => {
  const metadata = JSON.parse(paidResult()[0].value1);
  metadata.paymentType = "new-package";
  const { db, handler } = setup(paidResult({ value1: JSON.stringify(metadata) }));
  await db.collection("activePackages").updateOne({ uid: "student-1" }, { $set: { isActive: true, category: "school", type: "bangla_medium", expiryDate: new Date(Date.now() - 86400000).toISOString() } });
  await call(handler("get", "/ipn"), { query: { order_id: ORDER } });
  assert.equal(db.collection("activePackages")._all()[0].credit, 500);
});

test("a new package cannot convert credit from a different study profile", async () => {
  const metadata = JSON.parse(paidResult()[0].value1);
  metadata.paymentType = "new-package";
  const { db, handler } = setup(paidResult({ value1: JSON.stringify(metadata) }));
  await db.collection("activePackages").updateOne({ uid: "student-1" }, { $set: { isActive: true, category: "university", type: "english_medium" } });
  await call(handler("get", "/ipn"), { query: { order_id: ORDER } });
  assert.equal(db.collection("activePackages")._all()[0].credit, 500);
});
