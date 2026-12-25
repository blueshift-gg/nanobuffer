//! Accepts a nanobuffer buffer of the signer that holds "gm".
#![no_std]
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};

entrypoint!(process);
nostd_panic_handler!();

pub fn process(_program_id: &Address, accounts: &mut [AccountView], _data: &[u8]) -> ProgramResult {
    let [buffer, authority, ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    // The signer controls the buffer and, by signing, vouches for what is in it.
    let data = nanobuffer::read(buffer, authority)?;

    if *data != *b"gm" {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}
