require("dotenv").config();
const express = require("express");
const cors = require("cors");
const anchor = require("@coral-xyz/anchor");
const { Connection, PublicKey, Keypair } = require("@solana/web3.js");
const { getOrCreateAssociatedTokenAccount } = require("@solana/spl-token");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(express.json());

const allowedOrigins = process.env.FRONTEND_URL
  ? [process.env.FRONTEND_URL]
  : true; // allow all in local dev
app.use(cors({ origin: allowedOrigins }));

// ── Config ────────────────────────────────────────────────────────────────────

const RPC = process.env.SOLANA_RPC ?? "https://api.devnet.solana.com";
const CONFIG_PDA = new PublicKey(process.env.CONFIG_PDA);
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

const idl = JSON.parse(
  fs.readFileSync(path.join(__dirname, "workspace.idl.json"), "utf8")
);
const PROGRAM_ID = new PublicKey(idl.address);

// Production: set JUDGE_KEYPAIR to the JSON array string
// Local dev: set JUDGE_KEYPAIR_PATH to the file path
const judgeSecret = process.env.JUDGE_KEYPAIR
  ? JSON.parse(process.env.JUDGE_KEYPAIR)
  : JSON.parse(fs.readFileSync(process.env.JUDGE_KEYPAIR_PATH, "utf8"));
const judgeKeypair = Keypair.fromSecretKey(Uint8Array.from(judgeSecret));

const connection = new Connection(RPC, "confirmed");
const wallet = new anchor.Wallet(judgeKeypair);
const provider = new anchor.AnchorProvider(connection, wallet, { commitment: "confirmed" });
const program = new anchor.Program(idl, provider);

console.log("Judge pubkey:", judgeKeypair.publicKey.toBase58());
console.log("RPC:", RPC);

// ── Work submissions (file-backed) ────────────────────────────────────────────

const SUBMISSIONS_FILE = path.join(__dirname, "../data/submissions.json");

function loadSubmissions() {
  try {
    const raw = fs.readFileSync(SUBMISSIONS_FILE, "utf8");
    return new Map(Object.entries(JSON.parse(raw)));
  } catch {
    return new Map();
  }
}

function saveSubmissions(map) {
  fs.mkdirSync(path.dirname(SUBMISSIONS_FILE), { recursive: true });
  fs.writeFileSync(SUBMISSIONS_FILE, JSON.stringify(Object.fromEntries(map)));
}

const submissions = loadSubmissions();

// ── Helpers ───────────────────────────────────────────────────────────────────

async function getEscrow(escrowAddress) {
  const pda = new PublicKey(escrowAddress);
  const account = await program.account.escrow.fetch(pda);
  return { publicKey: pda, ...account };
}

function deriveEscrowPDA(maker, escrowId) {
  const idBuf = escrowId.toArrayLike(Buffer, "le", 8);
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("escrow"), maker.toBuffer(), idBuf],
    PROGRAM_ID
  );
  return pda;
}

function deriveVaultPDA(maker, escrowId) {
  const idBuf = escrowId.toArrayLike(Buffer, "le", 8);
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), maker.toBuffer(), idBuf],
    PROGRAM_ID
  );
  return pda;
}

async function findTokenAccount(owner, mint) {
  const accounts = await connection.getParsedTokenAccountsByOwner(owner, { mint });
  if (accounts.value.length === 0) {
    throw new Error(`No token account found for ${owner.toBase58()} / mint ${mint.toBase58()}`);
  }
  return accounts.value[0].pubkey;
}

// ── Routes ────────────────────────────────────────────────────────────────────

// Submit work (freelancer)
app.post("/submit-work", (req, res) => {
  const { escrowAddress, link, note } = req.body;
  if (!escrowAddress || !link) {
    return res.status(400).json({ error: "escrowAddress and link are required" });
  }
  submissions.set(escrowAddress, { link, note: note ?? "", submittedAt: Date.now() });
  saveSubmissions(submissions);
  res.json({ ok: true });
});

// Get work submission
app.get("/work/:escrowAddress", (req, res) => {
  const sub = submissions.get(req.params.escrowAddress);
  if (!sub) return res.status(404).json({ error: "No submission found" });
  res.json(sub);
});

// Approve escrow (client requests, judge signs)
app.post("/approve", async (req, res) => {
  const { escrowAddress } = req.body;
  if (!escrowAddress) return res.status(400).json({ error: "escrowAddress required" });

  try {
    const escrow = await getEscrow(escrowAddress);
    const escrowPDA = deriveEscrowPDA(escrow.maker, escrow.escrowId);
    const vaultPDA = deriveVaultPDA(escrow.maker, escrow.escrowId);

    const config = await program.account.config.fetch(CONFIG_PDA);
    const treasury = config.treasury;

    // Create the taker ATA if it doesn't exist (judge pays rent)
    const [takerTokenAccount, treasuryTokenAccount] = await Promise.all([
      getOrCreateAssociatedTokenAccount(connection, judgeKeypair, escrow.mint, escrow.taker),
      getOrCreateAssociatedTokenAccount(connection, judgeKeypair, escrow.mint, treasury),
    ]);
    const takerToken = takerTokenAccount.address;
    const treasuryToken = treasuryTokenAccount.address;

    const sig = await program.methods
      .approveEscrow()
      .accountsStrict({
        config: CONFIG_PDA,
        escrow: escrowPDA,
        vault: vaultPDA,
        takerToken,
        treasuryToken,
        mint: escrow.mint,
        judge: judgeKeypair.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

    res.json({ signature: sig });
  } catch (err) {
    console.error("[approve]", err);
    res.status(500).json({ error: err.message });
  }
});

// Reject escrow (client requests, judge signs)
app.post("/reject", async (req, res) => {
  const { escrowAddress } = req.body;
  if (!escrowAddress) return res.status(400).json({ error: "escrowAddress required" });

  try {
    const escrow = await getEscrow(escrowAddress);
    const escrowPDA = deriveEscrowPDA(escrow.maker, escrow.escrowId);
    const vaultPDA = deriveVaultPDA(escrow.maker, escrow.escrowId);

    const makerToken = await findTokenAccount(escrow.maker, escrow.mint);

    const sig = await program.methods
      .rejectEscrow()
      .accountsStrict({
        escrow: escrowPDA,
        vault: vaultPDA,
        makerToken,
        mint: escrow.mint,
        judge: judgeKeypair.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();

    res.json({ signature: sig });
  } catch (err) {
    console.error("[reject]", err);
    res.status(500).json({ error: err.message });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT ?? 3001;
app.listen(PORT, () => console.log(`API running on http://localhost:${PORT}`));
