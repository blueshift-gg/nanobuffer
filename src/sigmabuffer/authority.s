# The single authority baked into this deployment, as four little-endian u64
# words of its 32-byte public key. To build a deployable program, run:
#
#   yarn build:sigma <PUBKEY or keypair.json>
#
# The default is the zero key, which nobody can sign for: an unconfigured
# build accepts no writes and no closes. The script writes its own copy of
# this file to a temp dir, so this one always stays the zero key.
.equ AUTHORITY_0, 0x0000000000000000
.equ AUTHORITY_1, 0x0000000000000000
.equ AUTHORITY_2, 0x0000000000000000
.equ AUTHORITY_3, 0x0000000000000000
