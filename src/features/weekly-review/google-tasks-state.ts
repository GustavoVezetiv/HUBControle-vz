import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const cookiePrefix = "hub_vz_gt_flow_";
export const legacyStateCookieName = "hub_vz_google_tasks_state";
export const flowCookiePath = "/api/routine/google-tasks";
export const flowLifetimeSeconds = 30 * 60;
const maxPendingFlows = 8;
const flowPattern = /^([a-f0-9]{48})\.(\d{10})$/;

export function newGoogleTasksFlow() {
  return `${randomBytes(24).toString("hex")}.${Math.floor(Date.now() / 1000)}`;
}

export function googleTasksFlowCookie(state: string) {
  return cookiePrefix + state;
}

export function googleTasksFlowProof(state: string, userId: string, key: string) {
  return createHmac("sha256", key).update(`google-tasks-oauth\0${userId}\0${state}`).digest("hex");
}

export function googleTasksFlowMatches(state: string, value: string | undefined, userId: string, key: string) {
  const match = flowPattern.exec(state);
  if (!match || !value || !/^[a-f0-9]{64}$/.test(value)) return false;
  const ageSeconds = Math.floor(Date.now() / 1000) - Number(match[2]);
  if (ageSeconds < 0 || ageSeconds >= flowLifetimeSeconds) return false;
  const expected = googleTasksFlowProof(state, userId, key);
  return timingSafeEqual(Buffer.from(value, "hex"), Buffer.from(expected, "hex"));
}

export function oldFlowCookiesToDrop(names: string[]) {
  return names.flatMap(name => {
    if (!name.startsWith(cookiePrefix)) return [];
    const match = flowPattern.exec(name.slice(cookiePrefix.length));
    return match ? [{ name, issuedAt: Number(match[2]) }] : [];
  }).sort((left, right) => right.issuedAt - left.issuedAt)
    .slice(maxPendingFlows - 1).map(item => item.name);
}
