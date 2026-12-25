//! Accepts a buffer whose data has the sha256 given in the instruction: the
//! shape of every program that verifies bytes too big for a transaction.
#![no_std]
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};

entrypoint!(process);
nostd_panic_handler!();

pub fn process(
    _program_id: &Address,
    accounts: &mut [AccountView],
    expected: &[u8],
) -> ProgramResult {
    let [buffer, ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    // Anyone may have written this buffer. That is fine: the bytes are checked here.
    let data = nanobuffer::read_any(buffer)?;

    if solana_sha256_hasher::hash(&data).as_ref() != expected {
        return Err(ProgramError::InvalidInstructionData);
    }
    Ok(())
}
