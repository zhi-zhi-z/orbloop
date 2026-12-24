// Child probe: ORBLOOP_READ_ONLY=1 is set by the parent BEFORE module import.
import { isReadOnlyToolsetLocked, isHeadlessToolAllowed, getHeadlessToolAllowlist } from "../../src/security/headless-policy.js";

process.stdout.write(JSON.stringify({
  locked: isReadOnlyToolsetLocked(),
  read: isHeadlessToolAllowed("orbloop:read"),
  bash: isHeadlessToolAllowed("orbloop:bash"),
  count: getHeadlessToolAllowlist()?.length ?? 0,
}));
