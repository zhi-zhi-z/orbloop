// Child probe: OUROBOROS_READ_ONLY=1 is set by the parent BEFORE module import.
import { isReadOnlyToolsetLocked, isHeadlessToolAllowed, getHeadlessToolAllowlist } from "../../src/security/headless-policy.js";

process.stdout.write(JSON.stringify({
  locked: isReadOnlyToolsetLocked(),
  read: isHeadlessToolAllowed("ouroboros:read"),
  bash: isHeadlessToolAllowed("ouroboros:bash"),
  count: getHeadlessToolAllowlist()?.length ?? 0,
}));
