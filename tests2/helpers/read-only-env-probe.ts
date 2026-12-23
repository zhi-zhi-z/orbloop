// Child probe: env is set AFTER module evaluation, mirroring .env loaded inside
// bootstrap() after repl/headless-policy were imported. The lazy read-only latch
// must still take effect at first tool check and stay sticky.
import {
  setHeadlessToolAllowlist, clearHeadlessToolAllowlist,
  isHeadlessToolAllowed, isReadOnlyToolsetLocked,
} from "../../src/security/headless-policy.js";

process.env.OUROBOROS_READ_ONLY = "1";
setHeadlessToolAllowlist(["ouroboros:read", "ouroboros:bash"]);
clearHeadlessToolAllowlist();
process.stdout.write(JSON.stringify({
  locked: isReadOnlyToolsetLocked(),
  read: isHeadlessToolAllowed("ouroboros:read"),
  bash: isHeadlessToolAllowed("ouroboros:bash"),
}));
