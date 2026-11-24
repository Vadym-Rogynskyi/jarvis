import { describe, it } from "vitest";
import { demoCtx } from "../helpers/env";
import { runAgent } from "@/agent/runtime";
import { approveAndCommit, getProposal } from "@/features/proposals";

describe("demo conversation walk", () => {
  it("walks", async () => {
    const { ctx, clock } = await demoCtx();
    let conv: string | undefined;
    const say = async (m: string) => {
      const r = await runAgent(ctx, { conversationId: conv, message: m });
      conv = r.conversationId;
      console.log(`\n>>> ${m}\n${r.payload.text}\n  [progress] ${r.payload.progress.join(" | ")}\n  [cits] ${r.payload.citations.map((c) => c.label).join(" ; ")}\n  [proposals] ${r.payload.proposals?.join(",") ?? ""} draft=${r.payload.draftId ?? ""}`);
      return r;
    };
    await say("What changed since yesterday, what needs my attention, and what can you take off my plate?");
    await say("Why is this first?");
    await say("What about the second one?");
    await say("shorter");
    await say("Move the memo and draft the follow-up");
    await say("Make it warmer and shorter");
    await say("I need 90 minutes of memo work between 1 and 4 on Friday");
    const r = await say("Keep the first half hour free");
    const p = getProposal(ctx, r.payload.proposals![0])!;
    await say("What does this assignment require?");
    await say("Make those deliverables tasks");
    await say("Break-even at $30 fee, $5 variable cost, and $300 fixed costs with ten players and capacity of 8");
    await say("show the numbers");
    await say("If the club buys 10 shares of NOVA at $55, how do cash and weights change?");
    await say("Research graduate assistant tennis stipends in detail");
    await say("give me the source");
    await say("Check every weekday morning for new graduate assistant tennis roles in North Carolina and nearby states");
    await say("Remember that I prefer morning practice");
    await say("Actually, afternoon practice works better this semester");
    await say("Prepare me for my meeting");
    await say("Turn these notes into action items");
    await say("Compare the graduate assistant opportunities");
    await say("Draft an update for LinkedIn");
    await say("Привіт, що нового?");
    const a = await approveAndCommit(ctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    console.log("APPROVE", a.outcome, "receipt" in a ? a.receipt.message : "");
    const a2 = await approveAndCommit(ctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    console.log("APPROVE2", a2.outcome);
    void clock;
  });
});
