/**
 * @blueshift-gg/nanobuffer: write data of any size where a Solana program can read it,
 * as input to your instructions or as an account that stays. For your own
 * single-writer deployment, see `./sigma`.
 */
export { NANOBUFFER_ERRORS, NANOBUFFER_PROGRAM_ADDRESS } from "./program";
export { BufferError, NanoBuffer, type Assign, type Buffer, type BufferOptions, type BufferRpc, type BufferTransaction, type Close, type Signers, type Transport, type Write, type WriteData, type WriteOptions, type WritePlan } from "./client";
