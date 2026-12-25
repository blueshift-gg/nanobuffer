# sigmabuffer: the smallest buffer program. One authority, fixed at
# build time (authority.s); nothing stored in the account but your data, and
# no discriminators. Hand-written sBPF v3. Anyone can deploy their own copy.
#
# Requires (all live on mainnet):
#   SIMD-0321  r2 = pointer to instruction data at entry
#   SIMD-0449  u64 account pointers serialized after the program id
#
# Accounts:
#   0. buffer     writable, owned by this program (create it with the System
#                 Program; nothing to initialize)
#   1. authority  writable signer, the key in authority.s
#
# Instruction data:
#   [bytes ...][offset: u32 LE]   Write: bytes -> data[offset..], must fit
#   (empty)                       Close: all lamports to the authority
# Anything shorter than the 4-byte offset carries no Write, so it closes.
# Close only drains lamports: the runtime deletes a 0-lamport account at the
# end of the transaction, and there is no stored state to protect.
#
# Every error is Custom(1): not the authority, not a writable signer, or a
# write past the end of the buffer.
#
# r0 is never written on the Close success path: the VM zero-initializes
# every register except r1, r2 and r10, which all clients must match for
# consensus. Write returns sol_memcpy_'s r0 = 0.

.include "authority.s"

.equ FLAGS_SIGNER_MUT,  0x0101ff        # [0xff non-dup][1 signer][1 writable][0 not executable]

# Account 0 (buffer) is at a fixed offset from r1 (it can never be a duplicate).
.equ BUF_LAMPORTS,      0x0050
.equ BUF_DATA_LEN,      0x0058
.equ BUF_DATA,          0x0060

# Account 1 (authority), relative to its pointer from the SIMD-0449 slice.
.equ ACC_FLAGS,         0x0000
.equ ACC_KEY,           0x0008          # 4 words
.equ ACC_LAMPORTS,      0x0048

.globl entrypoint
entrypoint:
  # r5 = end of instruction data; the offset is its last 4 bytes (with under
  # 4 bytes this reads the length field just before r2, and is unused).
  ldxdw r3, [r2-8]
  mov64 r5, r3
  add64 r5, r2
  ldxw r6, [r5-4]                   # offset
  # Authority account: slice = align8(end + 32), entry [1]. With fewer than
  # 2 accounts this load is past the end of the input region and faults.
  add64 r5, 39
  and64 r5, -8
  ldxdw r5, [r5+8]
  ldxw r7, [r5+ACC_FLAGS]           # dup | signer | writable | executable
  jne r7, FLAGS_SIGNER_MUT, error
  ldxdw r7, [r5+ACC_KEY]
  lddw r8, AUTHORITY_0
  jne r7, r8, error
  ldxdw r7, [r5+ACC_KEY+8]
  lddw r8, AUTHORITY_1
  jne r7, r8, error
  ldxdw r7, [r5+ACC_KEY+16]
  lddw r8, AUTHORITY_2
  jne r7, r8, error
  ldxdw r7, [r5+ACC_KEY+24]
  lddw r8, AUTHORITY_3
  jne r7, r8, error
  jlt r3, 4, close

# ---------------------------------------------------------------- Write
  ldxdw r4, [r1+BUF_DATA_LEN]
  add64 r3, -4                      # n = len - 4
  add64 r1, r6
  add64 r6, r3                      # end = offset + n (< 2^33, no overflow)
  jgt r6, r4, error
  add64 r1, BUF_DATA                # dst = data + offset
  call sol_memcpy_                  # src = r2; r0 = 0
  exit

# ---------------------------------------------------------------- Close
close:
  ldxdw r6, [r1+BUF_LAMPORTS]
  ldxdw r7, [r5+ACC_LAMPORTS]
  add64 r7, r6
  stdw [r1+BUF_LAMPORTS], 0
  stxdw [r5+ACC_LAMPORTS], r7
  exit                              # r0 = 0 since entry

# ---------------------------------------------------------------- errors
error:
  mov64 r0, 1
  exit
