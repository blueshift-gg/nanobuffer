#![no_std]
use nanobuffer::NanoBuffer;
use pinocchio::{
    entrypoint, error::ProgramError, nostd_panic_handler, AccountView, Address, ProgramResult,
};
use solana_address::address;

entrypoint!(process);
nostd_panic_handler!();

const MY_AUTHORITY: Address = address!("MyAuthority11111111111111111111111111111111");

pub fn process(_program_id: &Address, accounts: &mut [AccountView], _data: &[u8]) -> ProgramResult {
    let [buffer, ..] = &*accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let buf = NanoBuffer::from_account_view(buffer, &MY_AUTHORITY)?;

    if buf.data() != b"gm" {
        return Err(ProgramError::InvalidAccountData);
    }
    Ok(())
}
