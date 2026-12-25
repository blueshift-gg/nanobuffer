//! Read, write and close nanobuffer buffers from an on-chain program,
//! zero-copy and without allocating.
//!
//! A buffer is `[authority: 32][data]`. Anyone can create one, so a buffer is
//! only as trustworthy as its authority: [`read`] checks it against the key
//! you expect, such as a known signer or your own PDA.
//!
//! ```ignore
//! let data = nanobuffer::read(buffer, &MY_AUTHORITY)?; // pinocchio
//! let data = nanobuffer::read_bytes(buffer.owner, &buffer.try_borrow_data()?, &MY_AUTHORITY)?; // Anchor, or anything else
//! ```
//!
//! [`Write`], [`Close`] and [`Assign`] call nanobuffer by CPI, so the
//! transaction must include the nanobuffer program. For your own sigmabuffer
//! deployment, see [`sigma`].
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

/// The data of a buffer account, given its owner and its bytes.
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

/// Borrows the data of a buffer account. Same checks and errors as
/// [`read_bytes`], plus a borrow error if the account is mutably borrowed.
/// Drop the result before a [`Write`] or [`Close`] of the same buffer.
pub fn read<'a>(
    account: &'a AccountView,
    authority: &Address,
) -> Result<Ref<'a, [u8]>, ProgramError> {
    if !account.owned_by(&ID) {
        return Err(ProgramError::IllegalOwner);
    }
    let bytes = account.try_borrow()?;
    read_bytes(&ID, &bytes, authority)?;
    Ok(Ref::map(bytes, |bytes| &bytes[HEADER..]))
}

/// The four bytes that end a [`Write`]'s data: where in the buffer's data
/// the bytes before them go.
pub const fn tag(offset: u32) -> [u8; 4] {
    // Past the u32 range no buffer is that large: saturate, and nanobuffer
    // refuses the write as out of bounds.
    offset.saturating_add(HEADER as u32).to_le_bytes()
}

/// Writes into a buffer. On a fresh buffer, created in this same
/// transaction, the write claims it: `authority` becomes its authority.
pub struct Write<'a> {
    pub buffer: &'a AccountView,
    /// The buffer's authority. Signs.
    pub authority: &'a AccountView,
    /// The bytes to write, followed by [`tag(offset)`](tag). A CPI needs one
    /// contiguous slice, so the tag lives in your buffer: nothing is copied.
    pub data: &'a [u8],
}

impl Write<'_> {
    pub fn invoke(&self) -> ProgramResult {
        self.invoke_signed(&[])
    }

    /// Errors with [`InvalidArgument`](ProgramError::InvalidArgument) if
    /// `data` is shorter than a tag, which nanobuffer would read as a Close
    /// or an Assign.
    pub fn invoke_signed(&self, signers: &[Signer]) -> ProgramResult {
        write(&ID, self.buffer, self.authority, self.data, signers)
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

    /// Writes into a buffer of your sigmabuffer.
    pub struct Write<'a> {
        pub program: &'a Address,
        pub buffer: &'a AccountView,
        /// The key compiled into the program. Signs.
        pub authority: &'a AccountView,
        /// The bytes to write, followed by their offset as a `u32` in
        /// little-endian (`offset.to_le_bytes()`).
        pub data: &'a [u8],
    }

    impl Write<'_> {
        pub fn invoke(&self) -> ProgramResult {
            self.invoke_signed(&[])
        }

        /// Errors with [`InvalidArgument`](ProgramError::InvalidArgument) if
        /// `data` is shorter than the offset, which sigmabuffer would read
        /// as a Close.
        pub fn invoke_signed(&self, signers: &[Signer]) -> ProgramResult {
            write(
                self.program,
                self.buffer,
                self.authority,
                self.data,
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

fn write(
    program: &Address,
    buffer: &AccountView,
    authority: &AccountView,
    data: &[u8],
    signers: &[Signer],
) -> ProgramResult {
    if data.len() < 4 {
        return Err(ProgramError::InvalidArgument);
    }
    invoke(program, buffer, authority, data, signers)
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
