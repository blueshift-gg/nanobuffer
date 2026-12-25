//! Accepts a buffer whose data has the sha256 given.
use anchor_lang::prelude::*;

declare_id!("Examp1e111111111111111111111111111111111111");

#[program]
pub mod verifier {
    use super::*;

    pub fn verify(ctx: Context<Verify>, expected: [u8; 32]) -> Result<()> {
        let buffer = &ctx.accounts.buffer;
        let bytes = buffer.try_borrow_data()?;
        let (_authority, proof) = nanobuffer::parse(buffer.owner, &bytes)?;

        require!(solana_sha256_hasher::hash(proof).to_bytes() == expected, ErrorCode::ConstraintRaw);
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Verify<'info> {
    /// CHECK: nanobuffer::parse checks the owner; the program verifies the bytes.
    pub buffer: UncheckedAccount<'info>,
}
