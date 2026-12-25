# nanobuffer: permissioned data buffers, hand-written sBPF assembly.
#
# Requires (all live on mainnet):
#   SIMD-0321  r2 = pointer to instruction data at entry
#   SIMD-0449  u64 account pointers serialized after the program id
#
# Accounts:
#   0. buffer          writable
#   1. authority       writable signer
#   2. new authority   Assign only
#
# Buffer data: [authority: 32][payload ...]
#
# Instructions are told apart by data length; only Write carries a tag:
#   Close   (empty)                     all lamports to the authority
#   Assign  1 to 3 bytes (any values)   authority := account 2's key
#   Write   [bytes ...][tag: u32 >= 32] bytes -> data[tag..]
#
# There is no Init: a fresh buffer's authority is zero, which no signer can
# match, so a Write whose signer mismatches a zero authority claims the
# buffer (stores the signer's key) and then writes. The buffer needn't sign:
# creating an account this program owns already takes a signature
# (createAccount, createAccountWithSeed's base, assign), so creating and
# writing in one transaction leaves no gap to front-run. This is what lets
# buffers live at createWithSeed addresses. Assign refuses the zero key, or
# anyone's next Write could claim the buffer.
#
# For Write the tag is the absolute account-data offset (payload offset + 32),
# so offset and the lower bound protecting the authority are one load and one
# compare, and the source of the copy is r2 itself.
#
# Close only drains lamports: the runtime deletes a 0-lamport account at the
# end of the transaction. Refunded within the same transaction it would just
# survive as the same buffer, with the same authority.
#
# r0 is never written on the success paths of Assign and Close: the VM
# zero-initializes every register except r1, r2 and r10 (solana-sbpf
# EbpfVm::new), which all clients must match for consensus (a lone `exit` is
# the canonical no-op program). Write returns sol_memcpy_'s r0 = 0.
#
# Errors (Custom):
#   1 authority is not a writable signer
#   2 signer is not the buffer authority
#   3 Assign: no new authority account
#   4 write is outside the buffer's data (tag below 32, or past the end)
#   5 Assign: new authority is the zero key

.equ IX_LEN,            -8      # u64 ix data length, relative to r2
.equ NUM_ACCOUNTS,      0x0000  # u64, relative to r1

# Account 0 (buffer) has a fixed offset from r1 (it can never be a duplicate).
.equ FLAGS_SIGNER_MUT,  0x0101ff  # [0xff non-dup][1 signer][1 writable][0 not executable]

.equ BUF_FLAGS,         0x0008
.equ BUF_LAMPORTS,      0x0050
.equ BUF_DATA_LEN,      0x0058
.equ BUF_DATA,          0x0060
.equ BUF_AUTH_0,        0x0060
.equ BUF_AUTH_1,        0x0068
.equ BUF_AUTH_2,        0x0070
.equ BUF_AUTH_3,        0x0078

# Account 1 (authority), relative to its pointer from the SIMD-0449 slice.
.equ ACC_FLAGS,         0x0000
.equ ACC_KEY_0,         0x0008
.equ ACC_KEY_1,         0x0010
.equ ACC_KEY_2,         0x0018
.equ ACC_KEY_3,         0x0020
.equ ACC_LAMPORTS,      0x0048

.globl entrypoint
entrypoint:
  # r5 = end of instruction data; a Write's u32 tag is its last 4 bytes. With
  # fewer than 4 data bytes this reads into the u64 length at r2-8 and the
  # result is unused: those lengths never reach Write.
  ldxdw r3, [r2+IX_LEN]
  mov64 r5, r3
  add64 r5, r2
  ldxw r6, [r5-4]                   # tag
  # Authority account: slice = align8(end + 32), entry [1]. With fewer than
  # 2 accounts this load is past the end of the input region and faults.
  add64 r5, 39
  and64 r5, -8
  ldxdw r5, [r5+8]
  ldxw r7, [r5+ACC_FLAGS]           # dup | signer | writable | executable
  jne r7, FLAGS_SIGNER_MUT, e_not_signer
  # Signer == stored authority, checked once for every instruction. Claiming
  # a fresh (zero) buffer is dispatched from the mismatch path.
  ldxdw r7, [r1+BUF_AUTH_0]
  ldxdw r8, [r5+ACC_KEY_0]
  jne r7, r8, mismatch
  ldxdw r7, [r1+BUF_AUTH_1]
  ldxdw r8, [r5+ACC_KEY_1]
  jne r7, r8, mismatch
  ldxdw r7, [r1+BUF_AUTH_2]
  ldxdw r8, [r5+ACC_KEY_2]
  jne r7, r8, mismatch
  ldxdw r7, [r1+BUF_AUTH_3]
  ldxdw r8, [r5+ACC_KEY_3]
  jne r7, r8, mismatch
  jlt r3, 4, short                  # Close or Assign

# ---------------------------------------------------------------- Write
write:
  jlt r6, 32, e_out_of_bounds       # would write into the authority
  ldxdw r4, [r1+BUF_DATA_LEN]
  add64 r3, -4                      # n = len - 4
  add64 r1, r6
  add64 r6, r3                      # end = offset + n (< 2^33)
  jgt r6, r4, e_out_of_bounds
  add64 r1, BUF_DATA                # dst = data + offset, offset >= 32
  call sol_memcpy_                  # src = r2; r0 = 0
  exit

short:
  jeq r3, 0, close

# ---------------------------------------------------------------- Assign
  ldxdw r7, [r1+NUM_ACCOUNTS]
  jlt r7, 3, e_no_new_authority
  # Account slice for 1-3 bytes of data: align8(r2 + len + 32) = r2 + 40,
  # since r2 is 8-aligned (it follows the u64 length). Entry [2]. Duplicates
  # resolve to the original account, so the key is always there.
  add64 r2, 40
  ldxdw r4, [r2+16]
  ldxdw r6, [r4+ACC_KEY_0]
  ldxdw r7, [r4+ACC_KEY_1]
  ldxdw r8, [r4+ACC_KEY_2]
  ldxdw r9, [r4+ACC_KEY_3]
  stxdw [r1+BUF_AUTH_0], r6
  stxdw [r1+BUF_AUTH_1], r7
  stxdw [r1+BUF_AUTH_2], r8
  stxdw [r1+BUF_AUTH_3], r9
  or64 r6, r7                       # the stores are rolled back on error
  or64 r6, r8
  or64 r6, r9
  jeq r6, 0, e_zero_authority
  exit                              # r0 = 0 since entry

# ---------------------------------------------------------------- Close
close:
  ldxdw r6, [r1+BUF_LAMPORTS]
  ldxdw r7, [r5+ACC_LAMPORTS]
  add64 r7, r6
  stdw [r1+BUF_LAMPORTS], 0
  stxdw [r5+ACC_LAMPORTS], r7
  exit                              # r0 = 0 since entry

# ---------------------------------------------------------------- claim
# A Write to a buffer whose authority is zero (fresh from the system
# program) claims it for the signer, then writes.
mismatch:
  jlt r3, 4, e_bad_authority        # Close and Assign need the authority
  ldxdw r7, [r1+BUF_AUTH_0]
  ldxdw r8, [r1+BUF_AUTH_1]
  or64 r7, r8
  ldxdw r8, [r1+BUF_AUTH_2]
  or64 r7, r8
  ldxdw r8, [r1+BUF_AUTH_3]
  or64 r7, r8
  jne r7, 0, e_bad_authority
  ldxdw r7, [r5+ACC_KEY_0]
  stxdw [r1+BUF_AUTH_0], r7
  ldxdw r7, [r5+ACC_KEY_1]
  stxdw [r1+BUF_AUTH_1], r7
  ldxdw r7, [r5+ACC_KEY_2]
  stxdw [r1+BUF_AUTH_2], r7
  ldxdw r7, [r5+ACC_KEY_3]
  stxdw [r1+BUF_AUTH_3], r7
  ja write                          # stores roll back if the write fails

# ---------------------------------------------------------------- errors
# r0 is still 0 on every error path (nothing writes it before sol_memcpy_,
# which only runs on success), so each label falls through one increment
# per code below it into a shared exit.
e_zero_authority:                           # 5
  add64 r0, 1
e_out_of_bounds:                            # 4
  add64 r0, 1
e_no_new_authority:                         # 3
  add64 r0, 1
e_bad_authority:                            # 2
  add64 r0, 1
e_not_signer:                               # 1
  add64 r0, 1
  exit
