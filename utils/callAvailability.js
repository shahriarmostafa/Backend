const { DEFAULT_STALE_AFTER_MS } = require("./sessionReaper");
const { RING_TIMEOUT_MS } = require("./callConstants");

const RING_EXPIRY_MS = RING_TIMEOUT_MS + 10 * 1000;
const STARTUP_GRACE_MS = 2 * 60 * 1000;
const milliseconds = (value) => Number(value?.toMillis?.() ?? value) || 0;

const assessCallAvailability = (call, sessions = [], now = Date.now()) => {
  const status = String(call?.status || "").toLowerCase();
  if (!["ringing", "accepted"].includes(status)) return { busy: false, status };
  const updatedAt = milliseconds(call.lastHeartbeatAt || call.acceptedAt || call.timestamp);
  if (status === "ringing") return { busy: now - updatedAt < RING_EXPIRY_MS, status };

  const live = sessions.filter((session) => !session.endTime);
  if (live.some((session) => now - milliseconds(session.lastHeartbeatAt || session.startTime) < DEFAULT_STALE_AFTER_MS)) {
    return { busy: true, status };
  }
  // Allow time for both phones to connect and create their accounting record.
  // Afterwards an ended/missing session must not reserve a teacher forever.
  return { busy: !sessions.length && now - updatedAt < STARTUP_GRACE_MS, status };
};

const makeCallAvailability = ({ firestore, callSessions, now = () => Date.now() }) => async (teacherId) => {
  const ref = firestore.collection("calls").doc(teacherId);
  const snapshot = await ref.get();
  const call = snapshot.exists ? snapshot.data() : null;
  if (!["ringing", "accepted"].includes(String(call?.status || "").toLowerCase())) return { busy: false };
  const sharedId = call.roomCallId || call.sessionId;
  const sessions = sharedId ? await callSessions.find({
    teacherId,
    $or: [{ sessionId: call.sessionId || sharedId }, { roomCallId: sharedId }],
  }).toArray() : [];
  const availability = assessCallAvailability(call, sessions, now());
  if (availability.busy) return availability;

  return firestore.runTransaction(async (transaction) => {
    const latest = await transaction.get(ref);
    const current = latest.exists ? latest.data() : null;
    // A different student may have claimed the teacher while we read Mongo.
    if (current?.sessionId !== call.sessionId || current?.status !== call.status ||
        milliseconds(current?.acceptedAt) !== milliseconds(call.acceptedAt)) {
      return { busy: ["ringing", "accepted"].includes(String(current?.status || "").toLowerCase()), status: current?.status };
    }
    if (current) transaction.set(ref, { status: "ended", endedAt: now(), endedReason: "stale-session" }, { merge: true });
    return { busy: false, releasedStaleCall: true };
  });
};

module.exports = { assessCallAvailability, makeCallAvailability };
