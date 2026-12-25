//! Write your program as if transactions had no size limit.
//!
//! A program has two inputs: instruction data, which one transaction limits,
//! and accounts. A buffer is an account used as input: an argument that
//! didn't fit the transaction, or data someone publishes for programs to
//! read.
//!
//! ```ignore
//! // An argument of any size: inline when it fits, in a buffer when it doesn't.
//! let proof = nanobuffer::argument(inline, accounts)?;
//! // Data published by the one key that can write to your own deployment.
//! let table = nanobuffer::sigma::read(buffer, &MY_SIGMABUFFER)?;
//! ```
//!
//! A buffer is `[authority: 32][data]`. Anyone can create one, fill it, and
//! assign it to any key without that key's signature, so the authority says
//! who can change the buffer now, never who wrote it. That is why [`read`],
//! and [`argument`] through it, want the authority's signature, as
//! instruction data has its signers'. The reads, by why your program trusts
//! the bytes:
//!
//! | Your program trusts the bytes because | Read with |
//! |---|---|
//! | they are an argument: inline, or in a buffer whose authority signs | [`argument`] |
//! | their authority signs this transaction | [`read`] |
//! | it verifies them itself, in this instruction (a proof, a hash it knows) | [`read_any`] |
//! | it verifies them over several transactions, and they must not change in between | [`read_frozen`], after the uploader assigned the buffer to your program's PDA |
//! | of who published them, a key that doesn't sign (a keeper, a backend) | [`sigma::read`], on your own deployment |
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

/// A buffer account's authority and data, given its owner and its bytes, for
/// programs that don't use pinocchio's `AccountView` (Anchor:
/// `parse(buffer.owner, &buffer.try_borrow_data()?)`).
///
/// This checks nothing about the authority: compare it yourself, as
/// [`read_frozen`] or [`read`] do, unless your program verifies the
/// data itself.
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

/// Borrows the data of a buffer, whoever wrote it.
///
/// For data your program verifies in this same instruction. It proves
/// nothing about the writer, and the buffer's authority can rewrite the
/// bytes before your next transaction: to verify over several, use
/// [`read_frozen`].
///
/// Errors: those of [`parse`]; a borrow error if the buffer is mutably
/// borrowed.
pub fn read_any(buffer: &AccountView) -> Result<Ref<'_, [u8]>, ProgramError> {
    borrow(buffer, |_| Ok(()))
}

/// Borrows the data of a buffer that only your program can change: one whose
/// authority is `holder`, a PDA of your program.
///
/// The uploader assigns the buffer to `holder`; from then on nobody can write
/// to it or close it but your program, signing for the PDA. Anyone can assign
/// any buffer to your PDA, so this still says nothing about who wrote the
/// bytes: record the buffer's address at your first step, verify the bytes,
/// and when done hand the buffer back with [`Assign`] so the uploader can
/// close it for the deposit.
///
/// Errors: those of [`read_any`];
/// [`InvalidAccountData`](ProgramError::InvalidAccountData) if `holder` is
/// not the buffer's authority.
pub fn read_frozen<'a>(
    buffer: &'a AccountView,
    holder: &Address,
) -> Result<Ref<'a, [u8]>, ProgramError> {
    borrow(buffer, |authority| {
        if authority == holder {
            Ok(())
        } else {
            Err(ProgramError::InvalidAccountData)
        }
    })
}

/// Borrows the data of a buffer whose authority signed this transaction:
/// an argument too big for the instruction data, with the same trust.
///
/// Without the signature the authority would prove nothing: anyone can fill
/// a buffer and assign it to a key they don't hold. For a writer that
/// doesn't sign, use [`sigma::read`].
///
/// Errors: those of [`read_frozen`];
/// [`MissingRequiredSignature`](ProgramError::MissingRequiredSignature) if
/// `authority` didn't sign.
pub fn read<'a>(
    buffer: &'a AccountView,
    authority: &AccountView,
) -> Result<Ref<'a, [u8]>, ProgramError> {
    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    read_frozen(buffer, authority.address())
}

/// An argument of any size, however it reached the program. Derefs to its bytes.
pub enum Argument<'a> {
    /// It fit the transaction: the bytes are in the instruction data.
    Inline(&'a [u8]),
    /// It didn't: the bytes are in a buffer whose authority signed.
    Buffer(Ref<'a, [u8]>),
}

impl core::ops::Deref for Argument<'_> {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Self::Inline(bytes) => bytes,
            Self::Buffer(bytes) => bytes,
        }
    }
}

/// The argument a client sent with `sendWithArgument`: `inline` is the rest
/// of your instruction data, `accounts` the accounts after your own.
///
/// With no accounts, the argument is `inline`, which may be empty. With
/// exactly `[buffer, authority]` and nothing inline, it is the buffer's
/// data, read as [`read`] does. Either way the bytes come from this
/// transaction's signers.
///
/// Errors: [`InvalidArgument`](ProgramError::InvalidArgument) for any other
/// shape, so nobody can supply both; otherwise those of [`read`].
pub fn argument<'a>(
    inline: &'a [u8],
    accounts: &'a [AccountView],
) -> Result<Argument<'a>, ProgramError> {
    match accounts {
        [] => Ok(Argument::Inline(inline)),
        [buffer, authority] if inline.is_empty() => read(buffer, authority).map(Argument::Buffer),
        _ => Err(ProgramError::InvalidArgument),
    }
}

/// Drop the result before a [`Write`] or [`Close`] of the same buffer.
fn borrow(
    buffer: &AccountView,
    check: impl FnOnce(&Address) -> ProgramResult,
) -> Result<Ref<'_, [u8]>, ProgramError> {
    let bytes = buffer.try_borrow()?;
    check(&parse(&buffer.owner(), &bytes)?.0)?;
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

/// Hands a buffer to `new_authority`, which needn't sign. With your PDA as
/// `authority` and its seeds in `invoke_signed`, this gives a buffer read
/// with [`read_frozen`] back to its uploader.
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
