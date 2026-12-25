//! Read the buffers of your own sigmabuffer deployment.
//!
//! A sigmabuffer is a copy of the buffer program with one authority compiled
//! in: only that key can ever write to or close its buffers, and the accounts
//! hold nothing but your data. So the owner is the whole check.
//!
//! ```ignore
//! let table = SigmaBuffer::from_account_view(account, &MY_SIGMABUFFER)?;
//! ```
//!
//! The `write` and `close` functions call your deployment by CPI, so the
//! transaction must include it. For the shared, permissionless program, use
//! the [`nanobuffer`](https://docs.rs/nanobuffer) crate.
#![no_std]
use pinocchio::{
    account::Ref,
    cpi::{invoke_signed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};

/// A borrowed buffer of your own sigmabuffer deployment. `program` is your
/// deployment's address. Drop it before a `write` or `close` of the same
/// account.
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

    /// Writes `bytes` at `offset` of a buffer of `program`, by CPI.
    /// `authority` is the key compiled in, and signs.
    ///
    /// The bytes are copied next to their offset on the stack, 1,024 at a
    /// time, with one CPI per chunk. Nothing is sent for empty `bytes`.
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
        let mut at = offset;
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
