// The tests name a program by its address, nanobuffer when left out; the SDK
// takes the program with its account layout. These wrappers translate.
import type { Address } from "@solana/kit";
import { planWrite as plan, type PlanOptions } from "../sdk/ts/common/client";
import { getCloseInstruction as close, getWriteInstruction as write, type BufferAccounts, type BufferProgram } from "../sdk/ts/common/program";
import { NANOBUFFER, NANOBUFFER_PROGRAM_ADDRESS } from "../sdk/ts/nanobuffer/program";

type ByAddress<T> = Omit<T, "program"> & { program?: Address };

export const target = (program?: Address): BufferProgram => (program === undefined || program === NANOBUFFER_PROGRAM_ADDRESS ? NANOBUFFER : { address: program, header: 0 });
export const planWrite = (data: Uint8Array, o: ByAddress<PlanOptions>) => plan(data, { ...o, program: target(o.program) });
export const getWriteInstruction = (i: ByAddress<BufferAccounts> & { offset: number; bytes: Uint8Array }) => write({ ...i, program: target(i.program) });
export const getCloseInstruction = (i: ByAddress<BufferAccounts>) => close({ ...i, program: target(i.program) });
