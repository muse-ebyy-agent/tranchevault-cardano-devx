// Browser shims for Node globals MeshJS dependencies expect.
import { Buffer } from "buffer";
import process from "process";

globalThis.Buffer = Buffer;
globalThis.process = process;
globalThis.global = globalThis;
