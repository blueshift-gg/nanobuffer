//! Read, write, assign and close nanobuffer buffers from a pinocchio program,
//! zero-copy and without allocating. Writes go by CPI, so the transaction
//! must include the nanobuffer program.
//!
//! Write data is `[bytes][tag: u32]`, so `write` takes your bytes followed by
//! [`TAG`] spare bytes, and fills in the tag in place. The first write to a
//! fresh buffer claims it for `authority`.
//!
//! Reading checks the owner and the authority in one call, and borrows the
//! buffer zero-copy:
//!
//! ```ignore
//! NanoBuffer::write(buffer, authority, 0, &mut *b"g\0\0\0\0")?; // claims it
//! NanoBuffer::write(buffer, authority, 1, &mut *b"m\0\0\0\0")?;
//!
//! let buf = NanoBuffer::from_account_view(buffer, authority.address())?;
//! assert_eq!(buf.data(), b"gm");
//! drop(buf); // nanobuffer needs the account unborrowed
//! NanoBuffer::close(buffer, authority)?;
//! ```
#![no_std]
use pinocchio::{
    account::Ref,
    cpi::invoke,
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};
use solana_address::address;

/// The shared nanobuffer program.
pub const ID: Address = address!("Buffer3k6hFxooeC7KURTBGgbqxdMaFZfDtuiSpfmk1f");

/// Bytes in front of the data in a nanobuffer buffer: its authority's key.
pub const HEADER: usize = 32;

/// Spare bytes at the end of the data passed to `write`.
pub const TAG: usize = 4;

/// A nanobuffer buffer, `[authority: 32][data]`, read in place from its account.
///
/// Anyone can create a nanobuffer buffer, so a buffer is only as trustworthy
/// as its authority: [`from_account_view`](Self::from_account_view) checks it
/// against the key you expect, such as your own PDA or a known signer.
#[repr(transparent)]
pub struct NanoBuffer([u8]);

impl NanoBuffer {
    /// Borrows the buffer, checking that nanobuffer owns it, that it holds the
    /// 32-byte header, and that `authority` is its authority.
    ///
    /// Errors: [`IllegalOwner`](ProgramError::IllegalOwner) if nanobuffer
    /// doesn't own it, [`InvalidAccountData`](ProgramError::InvalidAccountData)
    /// if it is shorter than the header or its authority isn't `authority`, or
    /// a borrow error if the account is already mutably borrowed.
    pub fn from_account_view<'a>(
        account: &'a AccountView,
        authority: &Address,
    ) -> Result<Ref<'a, NanoBuffer>, ProgramError> {
        if !account.owned_by(&ID) {
            return Err(ProgramError::IllegalOwner);
        }
        let bytes = account.try_borrow()?;
        if bytes.len() < HEADER || bytes[..HEADER] != *authority.as_ref() {
            return Err(ProgramError::InvalidAccountData);
        }
        Ok(Ref::map(bytes, Self::from_bytes))
    }

    /// Reads the buffer with no checks at all: not the owner, not the
    /// authority, not the borrow state.
    ///
    /// # Safety
    ///
    /// The caller guarantees that nanobuffer owns `account`, that its
    /// authority is one it trusts, and that nothing borrows the account
    /// mutably while the result is alive. An account shorter than the header
    /// makes [`authority`](Self::authority) and [`data`](Self::data) panic.
    pub unsafe fn from_account_view_unchecked(account: &AccountView) -> &NanoBuffer {
        Self::from_bytes(account.borrow_unchecked())
    }

    fn from_bytes(bytes: &[u8]) -> &NanoBuffer {
        // SAFETY: `NanoBuffer` is `#[repr(transparent)]` over `[u8]`.
        unsafe { &*(bytes as *const [u8] as *const NanoBuffer) }
    }
}

impl NanoBuffer {
    /// Writes bytes at `offset` into the data (after the header). `data` is
    /// the bytes plus [`TAG`] spare bytes. The buffer's authority signs. On a
    /// fresh buffer (created in this same transaction) the write claims it,
    /// making `authority` its authority.
    pub fn write(
        buffer: &AccountView,
        authority: &AccountView,
        offset: u32,
        data: &mut [u8],
    ) -> ProgramResult {
        let offset = offset
            .checked_add(HEADER as u32)
            .ok_or(ProgramError::InvalidArgument)?;
        invoke_buffer(&ID, buffer, authority, tag(data, offset)?)
    }

    /// Like `write`, for data that already ends in its u32 tag, such as a
    /// slice of your own instruction data: passed through as is, read-only.
    /// Refuses data shorter than the tag, which the program would read as
    /// another instruction. The tag is the offset + [`HEADER`].
    pub fn write_raw(buffer: &AccountView, authority: &AccountView, data: &[u8]) -> ProgramResult {
        if data.len() < TAG {
            return Err(ProgramError::InvalidArgument);
        }
        invoke_buffer(&ID, buffer, authority, data)
    }

    /// Hands the buffer to `new_authority`, which needn't sign. `authority`,
    /// the current one, signs.
    pub fn assign(
        buffer: &AccountView,
        authority: &AccountView,
        new_authority: &AccountView,
    ) -> ProgramResult {
        invoke(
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
        )
    }

    /// Closes the buffer by CPI, sending its deposit to `authority`, which
    /// signs. Drop any borrow of the buffer first: nanobuffer needs the
    /// account unborrowed.
    pub fn close(buffer: &AccountView, authority: &AccountView) -> ProgramResult {
        invoke_buffer(&ID, buffer, authority, &[])
    }

    /// The key that can write to and close this buffer.
    pub fn authority(&self) -> &Address {
        let key: &[u8; HEADER] = self.0[..HEADER].try_into().unwrap();
        // SAFETY: `Address` is `#[repr(transparent)]` over `[u8; 32]`.
        unsafe { &*(key as *const [u8; HEADER] as *const Address) }
    }

    /// Your data: everything after the authority.
    pub fn data(&self) -> &[u8] {
        &self.0[HEADER..]
    }
}

/// Invokes `program` with `[buffer (writable), authority (writable, signer)]`.
fn invoke_buffer(
    program: &Address,
    buffer: &AccountView,
    authority: &AccountView,
    data: &[u8],
) -> ProgramResult {
    invoke(
        &InstructionView {
            program_id: program,
            data,
            accounts: &[
                InstructionAccount::writable(buffer.address()),
                InstructionAccount::writable_signer(authority.address()),
            ],
        },
        &[buffer, authority],
    )
}

/// Every non-empty instruction is `[bytes][tag: u32 LE]`. `data` is the
/// bytes followed by 4 spare bytes: the tag goes there, in place.
fn tag(data: &mut [u8], tag: u32) -> Result<&[u8], ProgramError> {
    let at = data
        .len()
        .checked_sub(TAG)
        .ok_or(ProgramError::InvalidArgument)?;
    data[at..].copy_from_slice(&tag.to_le_bytes());
    Ok(data)
}
