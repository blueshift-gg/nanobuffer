//! Write your program as if transactions had no size limit.
//!
//! A program has two inputs: instruction data, which one transaction limits,
//! and accounts. A buffer is an account used as input: data that didn't fit
//! the transaction, or data someone publishes for programs to read.
//!
//! ```ignore
//! // Data of any size: inline when it fits, in a buffer when it doesn't.
//! let proof = Data::from_instruction(inline, accounts)?;
//! // A buffer alone.
//! let buffer = NanoBuffer::from_account_view(account)?;
//! // Data published by the one key that can write to your own deployment.
//! let table = SigmaBuffer::from_account_view(account, &MY_SIGMABUFFER)?;
//! ```
//!
//! A nanobuffer is `[authority: 32][data]`. The authority is who can change
//! or close it now. It doesn't say who wrote the bytes: anyone can fill a
//! buffer and assign it to any key. So:
//!
//! | Your program trusts the bytes because | Read with |
//! |---|---|
//! | it verifies them itself, in this instruction (a proof, a hash it knows) | [`Data::from_instruction`], or [`NanoBuffer::from_account_view`] |
//! | it verifies them over several transactions, and they must not change in between | [`NanoBuffer::frozen`], after the writer assigned the buffer to your program's PDA |
//! | of who published them (a keeper, a backend) | [`SigmaBuffer::from_account_view`], on your own deployment |
//!
//! The `write`, `close` and `assign` functions call the buffer program by
//! CPI, so the transaction must include it.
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

/// Bytes in front of the data in a nanobuffer: its authority's key.
const HEADER: usize = 32;

/// A nanobuffer account's authority and data, given its owner and its bytes,
/// for programs that don't use pinocchio's `AccountView` (Anchor:
/// `parse(buffer.owner, &buffer.try_borrow_data()?)`).
///
/// Errors: [`IllegalOwner`](ProgramError::IllegalOwner) if nanobuffer doesn't
/// own the account, [`InvalidAccountData`](ProgramError::InvalidAccountData)
/// if it is too short to be a buffer.
pub fn parse<'a>(
    owner: &Address,
    account_data: &'a [u8],
) -> Result<(Address, &'a [u8]), ProgramError> {
    if owner != &ID {
        return Err(ProgramError::IllegalOwner);
    }
    let (authority, data) = account_data
        .split_first_chunk::<HEADER>()
        .ok_or(ProgramError::InvalidAccountData)?;
    Ok((Address::new_from_array(*authority), data))
}

/// A borrowed buffer of the shared nanobuffer program. Drop it before a
/// `write` or `close` of the same account.
pub struct NanoBuffer<'a>(Ref<'a, [u8]>);

impl<'a> NanoBuffer<'a> {
    /// Borrows a buffer, whoever wrote it: for data your program verifies.
    /// The only check is that nanobuffer owns the account.
    ///
    /// Errors: those of [`parse`]; a borrow error if the account is mutably
    /// borrowed.
    pub fn from_account_view(account: &'a AccountView) -> Result<Self, ProgramError> {
        let bytes = account.try_borrow()?;
        parse(&account.owner(), &bytes)?;
        Ok(Self(bytes))
    }

    /// The data: the account's bytes after the authority.
    pub fn data(&self) -> &[u8] {
        &self.0[HEADER..]
    }

    /// Who can change or close the buffer now. Not who wrote it.
    pub fn authority(&self) -> Address {
        Address::new_from_array(*self.0.first_chunk::<HEADER>().unwrap())
    }

    /// The data, if only your program can change it: if the authority is
    /// `holder`, a PDA of your program.
    ///
    /// For checks over several transactions. The writer assigns the buffer
    /// to `holder`; from then on nobody can write to it or close it but your
    /// program, signing for the PDA. Record the buffer's address at your
    /// first step, and when done hand it back with
    /// [`assign_signed`](Self::assign_signed) so the writer can close it for
    /// the deposit.
    ///
    /// Errors: [`InvalidAccountData`](ProgramError::InvalidAccountData) if
    /// `holder` is not the authority.
    pub fn frozen(&self, holder: &Address) -> Result<&[u8], ProgramError> {
        if &self.authority() != holder {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(self.data())
    }

    /// Writes `bytes` at `offset` of a buffer's data, by CPI. `authority`
    /// signs. On a fresh buffer, created in this same transaction, the write
    /// claims it: `authority` becomes its authority.
    ///
    /// The bytes are copied next to their offset on the stack, 1,024 at a
    /// time, with one CPI per chunk (about 80 CU for the copy, on a CPI of
    /// about 1,200). Nothing is sent for empty `bytes`.
    pub fn write(
        buffer: &AccountView,
        authority: &AccountView,
        offset: u32,
        bytes: &[u8],
    ) -> ProgramResult {
        Self::write_signed(buffer, authority, offset, bytes, &[])
    }

    /// [`write`](Self::write), with `authority` a PDA of your program.
    pub fn write_signed(
        buffer: &AccountView,
        authority: &AccountView,
        offset: u32,
        bytes: &[u8],
        signers: &[Signer],
    ) -> ProgramResult {
        let at = offset.checked_add(HEADER as u32);
        write(&ID, buffer, authority, at, bytes, signers)
    }

    /// Closes a buffer by CPI, sending its deposit to `authority`, who signs.
    pub fn close(buffer: &AccountView, authority: &AccountView) -> ProgramResult {
        Self::close_signed(buffer, authority, &[])
    }

    /// [`close`](Self::close), with `authority` a PDA of your program.
    pub fn close_signed(
        buffer: &AccountView,
        authority: &AccountView,
        signers: &[Signer],
    ) -> ProgramResult {
        invoke(&ID, buffer, authority, &[], signers)
    }

    /// Hands a buffer to `new_authority` by CPI. `authority` signs.
    pub fn assign(
        buffer: &AccountView,
        authority: &AccountView,
        new_authority: &AccountView,
    ) -> ProgramResult {
        Self::assign_signed(buffer, authority, new_authority, &[])
    }

    /// [`assign`](Self::assign), with `authority` a PDA of your program: how
    /// a buffer read with [`frozen`](Self::frozen) goes back to its writer.
    pub fn assign_signed(
        buffer: &AccountView,
        authority: &AccountView,
        new_authority: &AccountView,
        signers: &[Signer],
    ) -> ProgramResult {
        invoke_signed(
            &InstructionView {
                program_id: &ID,
                data: &[0],
                accounts: &[
                    InstructionAccount::writable(buffer.address()),
                    InstructionAccount::writable_signer(authority.address()),
                    InstructionAccount::readonly(new_authority.address()),
                ],
            },
            &[buffer, authority, new_authority],
            signers,
        )
    }
}

/// Data of any size, however it reached the program. Derefs to its bytes.
pub enum Data<'a> {
    /// It fit the transaction: the bytes are in the instruction data.
    Inline(&'a [u8]),
    /// It didn't: the bytes are in a buffer.
    Buffer(NanoBuffer<'a>),
}

impl<'a> Data<'a> {
    /// What a client sent with `write(data, build)`: `inline` is the rest of
    /// your instruction data, `accounts` the accounts after your own.
    ///
    /// With no accounts, the data is `inline`, which may be empty. With
    /// exactly `[buffer]` and nothing inline, it is the buffer's data, read
    /// as [`NanoBuffer::from_account_view`] does: bytes for your program to
    /// verify, whoever wrote them.
    ///
    /// Errors: [`InvalidArgument`](ProgramError::InvalidArgument) for any
    /// other shape, so nobody can supply both; otherwise those of
    /// [`NanoBuffer::from_account_view`].
    pub fn from_instruction(
        inline: &'a [u8],
        accounts: &'a [AccountView],
    ) -> Result<Self, ProgramError> {
        match accounts {
            [] => Ok(Self::Inline(inline)),
            [buffer] if inline.is_empty() => {
                NanoBuffer::from_account_view(buffer).map(Self::Buffer)
            }
            _ => Err(ProgramError::InvalidArgument),
        }
    }
}

impl core::ops::Deref for Data<'_> {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Self::Inline(bytes) => bytes,
            Self::Buffer(buffer) => buffer.data(),
        }
    }
}

/// A borrowed buffer of your own sigmabuffer deployment: one authority
/// compiled in, and accounts that hold nothing but your data. `program` is
/// your deployment's address.
pub struct SigmaBuffer<'a>(Ref<'a, [u8]>);

impl<'a> SigmaBuffer<'a> {
    /// Borrows a buffer of your sigmabuffer `program`. Only the key compiled
    /// into that program can write, so the owner is the whole check:
    /// [`IllegalOwner`](ProgramError::IllegalOwner) if it differs.
    pub fn from_account_view(
        account: &'a AccountView,
        program: &Address,
    ) -> Result<Self, ProgramError> {
        if !account.owned_by(program) {
            return Err(ProgramError::IllegalOwner);
        }
        account.try_borrow().map(Self)
    }

    /// The data: the whole account.
    pub fn data(&self) -> &[u8] {
        &self.0
    }

    /// Writes `bytes` at `offset` of a buffer of `program`, by CPI, as
    /// [`NanoBuffer::write`] does. `authority` is the key compiled in.
    pub fn write(
        program: &Address,
        buffer: &AccountView,
        authority: &AccountView,
        offset: u32,
        bytes: &[u8],
    ) -> ProgramResult {
        Self::write_signed(program, buffer, authority, offset, bytes, &[])
    }

    /// [`write`](Self::write), with `authority` a PDA of your program.
    pub fn write_signed(
        program: &Address,
        buffer: &AccountView,
        authority: &AccountView,
        offset: u32,
        bytes: &[u8],
        signers: &[Signer],
    ) -> ProgramResult {
        write(program, buffer, authority, Some(offset), bytes, signers)
    }

    /// Closes a buffer of `program` by CPI, sending its deposit to `authority`.
    pub fn close(
        program: &Address,
        buffer: &AccountView,
        authority: &AccountView,
    ) -> ProgramResult {
        Self::close_signed(program, buffer, authority, &[])
    }

    /// [`close`](Self::close), with `authority` a PDA of your program.
    pub fn close_signed(
        program: &Address,
        buffer: &AccountView,
        authority: &AccountView,
        signers: &[Signer],
    ) -> ProgramResult {
        invoke(program, buffer, authority, &[], signers)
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
