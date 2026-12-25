//! Read, write and close nanobuffer buffers from an on-chain program,
//! without allocating.
//!
//! A buffer is `[authority: 32][data]`. Anyone can create one, fill it, and
//! assign it to any key without that key's signature. So the authority in a
//! buffer says who controls it now, not who wrote it. [`read`] therefore also
//! requires the authority to have signed the transaction: the signer chose
//! this buffer.
//!
//! ```ignore
//! let data = nanobuffer::read(buffer, authority)?;
//! ```
//!
//! For data from a key that doesn't sign, use your own deployment
//! ([`sigma`]), which only one key can ever write to.
//!
//! [`Write`], [`Close`] and [`Assign`] call nanobuffer by CPI, so the
//! transaction must include the nanobuffer program.
#![no_std]
use pinocchio::{
    account::Ref,
    cpi::{invoke_signed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};
use solana_address::address;

/// The shared nanobuffer program.
pub const ID: Address = address!("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");

/// Bytes in front of the data in a buffer: its authority's key.
const HEADER: usize = 32;

/// The data of a buffer account, given its owner and its bytes, for programs
/// that don't use pinocchio's `AccountView` (Anchor: `buffer.owner`,
/// `&buffer.try_borrow_data()?`, `authority.key`).
///
/// This proves only that `authority` controls the buffer now. Anyone can
/// fill a buffer and assign it to `authority`, so trust the data only if
/// `authority` signed this transaction (an Anchor `Signer`), or if your
/// program created the buffer and recorded its address.
///
/// Errors: [`IllegalOwner`](ProgramError::IllegalOwner) if nanobuffer doesn't
/// own the account, [`InvalidAccountData`](ProgramError::InvalidAccountData)
/// if `authority` is not the buffer's authority.
pub fn read_bytes<'a>(
    owner: &Address,
    account_data: &'a [u8],
    authority: &Address,
) -> Result<&'a [u8], ProgramError> {
    if owner != &ID {
        return Err(ProgramError::IllegalOwner);
    }
    match account_data.split_at_checked(HEADER) {
        Some((key, data)) if key == authority.as_ref() => Ok(data),
        _ => Err(ProgramError::InvalidAccountData),
    }
}

/// Borrows the data of a buffer that `authority` controls and, by signing
/// this transaction, vouches for.
///
/// Errors: those of [`read_bytes`];
/// [`MissingRequiredSignature`](ProgramError::MissingRequiredSignature) if
/// `authority` didn't sign; a borrow error if the buffer is mutably borrowed.
/// Drop the result before a [`Write`] or [`Close`] of the same buffer.
pub fn read<'a>(
    buffer: &'a AccountView,
    authority: &AccountView,
) -> Result<Ref<'a, [u8]>, ProgramError> {
    if !buffer.owned_by(&ID) {
        return Err(ProgramError::IllegalOwner);
    }
    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let bytes = buffer.try_borrow()?;
    read_bytes(&ID, &bytes, authority.address())?;
    Ok(Ref::map(bytes, |bytes| &bytes[HEADER..]))
}

/// Writes `bytes` at `offset` of a buffer's data. On a fresh buffer, created
/// in this same transaction, the write claims it: `authority` becomes its
/// authority.
///
/// The bytes are copied next to their offset on the stack, 1,024 at a time,
/// with one CPI per chunk (about 80 CU for the copy, on a CPI of about
/// 1,200). Nothing is sent for empty `bytes`.
pub struct Write<'a> {
    pub buffer: &'a AccountView,
    /// The buffer's authority. Signs.
    pub authority: &'a AccountView,
    pub offset: u32,
    pub bytes: &'a [u8],
}

impl Write<'_> {
    pub fn invoke(&self) -> ProgramResult {
        self.invoke_signed(&[])
    }

    pub fn invoke_signed(&self, signers: &[Signer]) -> ProgramResult {
        let at = self.offset.checked_add(HEADER as u32);
        write(&ID, self.buffer, self.authority, at, self.bytes, signers)
    }
}

/// Closes a buffer, sending its deposit to `authority`.
pub struct Close<'a> {
    pub buffer: &'a AccountView,
    /// The buffer's authority. Signs, and receives the deposit.
    pub authority: &'a AccountView,
}

impl Close<'_> {
    pub fn invoke(&self) -> ProgramResult {
        self.invoke_signed(&[])
    }

    pub fn invoke_signed(&self, signers: &[Signer]) -> ProgramResult {
        invoke(&ID, self.buffer, self.authority, &[], signers)
    }
}

/// Hands a buffer to `new_authority`, which needn't sign.
pub struct Assign<'a> {
    pub buffer: &'a AccountView,
    /// The current authority. Signs.
    pub authority: &'a AccountView,
    pub new_authority: &'a AccountView,
}

impl Assign<'_> {
    pub fn invoke(&self) -> ProgramResult {
        self.invoke_signed(&[])
    }

    pub fn invoke_signed(&self, signers: &[Signer]) -> ProgramResult {
        invoke_signed(
            &InstructionView {
                program_id: &ID,
                data: &[0],
                accounts: &[
                    InstructionAccount::writable(self.buffer.address()),
                    InstructionAccount::writable_signer(self.authority.address()),
                    InstructionAccount::readonly(self.new_authority.address()),
                ],
            },
            &[self.buffer, self.authority, self.new_authority],
            signers,
        )
    }
}

/// Your own sigmabuffer deployment: one authority compiled in, and buffers
/// that hold nothing but your data. `program` is your deployment's address.
pub mod sigma {
    use super::*;

    /// Borrows the data of a buffer of your sigmabuffer `program`. Only the
    /// key compiled into that program can write, so the owner is the whole
    /// check: [`IllegalOwner`](ProgramError::IllegalOwner) if it differs.
    pub fn read<'a>(
        account: &'a AccountView,
        program: &Address,
    ) -> Result<Ref<'a, [u8]>, ProgramError> {
        if !account.owned_by(program) {
            return Err(ProgramError::IllegalOwner);
        }
        account.try_borrow()
    }

    /// Writes `bytes` at `offset` of a buffer of your sigmabuffer, as
    /// [`Write`](super::Write) does.
    pub struct Write<'a> {
        pub program: &'a Address,
        pub buffer: &'a AccountView,
        /// The key compiled into the program. Signs.
        pub authority: &'a AccountView,
        pub offset: u32,
        pub bytes: &'a [u8],
    }

    impl Write<'_> {
        pub fn invoke(&self) -> ProgramResult {
            self.invoke_signed(&[])
        }

        pub fn invoke_signed(&self, signers: &[Signer]) -> ProgramResult {
            let at = Some(self.offset);
            write(
                self.program,
                self.buffer,
                self.authority,
                at,
                self.bytes,
                signers,
            )
        }
    }

    /// Closes a buffer of your sigmabuffer, sending its deposit to `authority`.
    pub struct Close<'a> {
        pub program: &'a Address,
        pub buffer: &'a AccountView,
        /// The key compiled into the program. Signs, and receives the deposit.
        pub authority: &'a AccountView,
    }

    impl Close<'_> {
        pub fn invoke(&self) -> ProgramResult {
            self.invoke_signed(&[])
        }

        pub fn invoke_signed(&self, signers: &[Signer]) -> ProgramResult {
            invoke(self.program, self.buffer, self.authority, &[], signers)
        }
    }
}

/// Bytes one write CPI carries. Larger writes take one CPI per chunk.
const CHUNK: usize = 1024;

/// Sends `bytes` to `program` as `[chunk][at: u32]` instructions, `at`
/// advancing by each chunk. `None` is an offset past the `u32` range.
fn write(
    program: &Address,
    buffer: &AccountView,
    authority: &AccountView,
    at: Option<u32>,
    bytes: &[u8],
    signers: &[Signer],
) -> ProgramResult {
    let mut at = at.ok_or(ProgramError::InvalidArgument)?;
    let mut data = [0u8; CHUNK + 4];
    for chunk in bytes.chunks(CHUNK) {
        let n = chunk.len();
        data[..n].copy_from_slice(chunk);
        data[n..n + 4].copy_from_slice(&at.to_le_bytes());
        invoke(program, buffer, authority, &data[..n + 4], signers)?;
        // A chunk that ends past the u32 range was refused above as out of bounds.
        at = at.wrapping_add(n as u32);
    }
    Ok(())
}

/// Invokes `program` with `[buffer (writable), authority (writable, signer)]`.
fn invoke(
    program: &Address,
    buffer: &AccountView,
    authority: &AccountView,
    data: &[u8],
    signers: &[Signer],
) -> ProgramResult {
    invoke_signed(
        &InstructionView {
            program_id: program,
            data,
            accounts: &[
                InstructionAccount::writable(buffer.address()),
                InstructionAccount::writable_signer(authority.address()),
            ],
        },
        &[buffer, authority],
        signers,
    )
}
