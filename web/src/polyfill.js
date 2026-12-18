// stellar-sdk expects Node's Buffer in some code paths.
import { Buffer } from "buffer";
if (!globalThis.Buffer) globalThis.Buffer = Buffer;
