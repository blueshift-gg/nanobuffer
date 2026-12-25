//! Read, write and close buffers of your own sigmabuffer deployment from a
//! pinocchio program, zero-copy and without allocating. Writes go by CPI, so
//! the transaction must include your program. There is no initialize: a
//! buffer is a fresh account owned by your program, and its first write is a
//! plain write.
//!
//! Write data is `[bytes][offset: u32]`, so `write` takes your bytes followed
//! by [`TAG`] spare bytes, and fills in the offset in place.
//!
//! ```ignore
//! SigmaBuffer::write(buffer, &MY_SIGMABUFFER, authority, 0, &mut *b"gm\0\0\0\0")?;
//!
//! let buf = SigmaBuffer::from_account_view(buffer, &MY_SIGMABUFFER)?;
//! assert_eq!(buf.data(), b"gm");
//! drop(buf); // your program needs the account unborrowed
//! SigmaBuffer::close(buffer, &MY_SIGMABUFFER, authority)?;
//! ```
#![no_std]
use pinocchio::{
    account::Ref,
    cpi::invoke,
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};

/// Spare bytes at the end of the data passed to `write`.
pub const TAG: usize = 4;

/// A buffer of your own sigmabuffer deployment: just your data, from byte 0,
/// read in place from its account.
#[repr(transparent)]
pub struct SigmaBuffer([u8]);

impl SigmaBuffer {
    /// Borrows the buffer, checking that your sigmabuffer `program_id` owns it.
    /// Only the key compiled into that program can write, so that is the whole
    /// check.
    ///
    /// Errors: [`IllegalOwner`](ProgramError::IllegalOwner) if `program_id`
    /// doesn't own it, or a borrow error if the account is already mutably
    /// borrowed.
    pub fn from_account_view<'a>(
        account: &'a AccountView,
        program_id: &Address,
    ) -> Result<Ref<'a, SigmaBuffer>, ProgramError> {
        if !account.owned_by(program_id) {
            return Err(ProgramError::IllegalOwner);
        }
        Ok(Ref::map(account.try_borrow()?, Self::from_bytes))
    }

    /// Reads the buffer with no checks at all: not the owner, not the borrow
    /// state.
    ///
    /// # Safety
    ///
    /// The caller guarantees that your sigmabuffer program owns `account`, and
    /// that nothing borrows the account mutably while the result is alive.
    pub unsafe fn from_account_view_unchecked(account: &AccountView) -> &SigmaBuffer {
        Self::from_bytes(account.borrow_unchecked())
    }

    fn from_bytes(bytes: &[u8]) -> &SigmaBuffer {
        // SAFETY: `SigmaBuffer` is `#[repr(transparent)]` over `[u8]`.
        unsafe { &*(bytes as *const [u8] as *const SigmaBuffer) }
    }
}

impl SigmaBuffer {
    /// Writes bytes at `offset` in the buffer of your sigmabuffer `program`.
    /// `data` is the bytes plus [`TAG`] spare bytes. `authority`, the key
    /// compiled into the program, signs.
    pub fn write(
        buffer: &AccountView,
        program: &Address,
        authority: &AccountView,
        offset: u32,
        data: &mut [u8],
    ) -> ProgramResult {
        invoke_buffer(program, buffer, authority, tag(data, offset)?)
    }

    /// Like `write`, for data that already ends in its u32 tag, such as a
    /// slice of your own instruction data: passed through as is, read-only.
    /// Refuses data shorter than the tag, which the program would read as
    /// another instruction.
    pub fn write_raw(
        buffer: &AccountView,
        program: &Address,
        authority: &AccountView,
        data: &[u8],
    ) -> ProgramResult {
        if data.len() < TAG {
            return Err(ProgramError::InvalidArgument);
        }
        invoke_buffer(program, buffer, authority, data)
    }

    /// Closes the buffer of your sigmabuffer `program` by CPI, sending its
    /// deposit to `authority`: the key compiled into the program, which
    /// signs. Drop any borrow of the buffer first: the program needs the
    /// account unborrowed.
    pub fn close(
        buffer: &AccountView,
        program: &Address,
        authority: &AccountView,
    ) -> ProgramResult {
        invoke_buffer(program, buffer, authority, &[])
    }

    /// Your data.
    pub fn data(&self) -> &[u8] {
        &self.0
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
