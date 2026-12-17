import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import AgreementDetail from "@/components/AgreementDetail";
import { documentToAgreement } from "@/lib/splitSheetAgreement";
import { buildSplitSheetPdfModel, supportingFields } from "@/lib/splitSheetPdfModel";
import { splitSigningEvidence } from "@/lib/splitSigningEvidence";
import { makeSignedDocument } from "@/test/fixtures/splitSheet";

vi.mock("@/integrations/supabase/client", () => ({ isSupabaseConfigured: true, supabase: {} }));
vi.mock("@/lib/splitSheetDownload", () => ({ downloadSplitSheetRecord: vi.fn() }));

type Document = ReturnType<typeof makeSignedDocument>;
type Signature = Document["splitSignatures"][number];
const orphan = (doc: Document): Signature => ({
  ...doc.splitSignatures[1], id: "orphan", collaboratorId: "unknown-party",
  collaboratorName: "Maya Rios", signerUserId: doc.creatorUserId,
});
const minimalOrphan = (doc: Document): Signature => ({
  id: "minimal-orphan", proposalVersionId: doc.currentProposalId!, collaboratorId: "unknown-party", status: "Signed",
} as Signature);

describe("current unresolved Signed evidence", () => {
  for (const order of ["before", "after"] as const) {
    it.each([
      ["full snapshot with a roster name/account", orphan],
      ["minimal snapshot", minimalOrphan],
      ["missing participant", (doc: Document) => {
        const item = minimalOrphan(doc); delete (item as Partial<Signature>).collaboratorId; return item;
      }],
      ["empty participant", (doc: Document) => ({ ...orphan(doc), collaboratorId: "" })],
      ["whitespace participant", (doc: Document) => ({ ...orphan(doc), collaboratorId: " " })],
    ] as const)(`does not certify %s ${order} the legitimate records`, (_, extra) => {
      const doc = makeSignedDocument();
      if (order === "before") doc.splitSignatures.unshift(extra(doc)); else doc.splitSignatures.push(extra(doc));
      const before = JSON.stringify(doc);
      const evidence = splitSigningEvidence(doc, "server");
      expect(evidence).toMatchObject({ signed: false, verified: false, signedCount: 2 });
      expect(evidence.people.every(person => person.confirmed)).toBe(true);
      const model = buildSplitSheetPdfModel(doc, doc.creatorProfile, undefined, "server");
      expect(model).toMatchObject({ signed: false, verified: false, signedCount: 2 });
      expect(model.people).toHaveLength(2);
      expect(model.document).toBe(doc);
      expect(supportingFields(model).flatMap(group => group.fields)).toContainEqual(["Recorded status", "Verified and Stored"]);
      render(<AgreementDetail agreement={documentToAgreement(doc)} viewerProfile={doc.creatorProfile} />);
      expect(screen.getByText("2 / 2")).toBeInTheDocument();
      expect(screen.getByText("Evidence incomplete")).toBeInTheDocument();
      expect(screen.getByText(/^Additional current signing evidence cannot be matched/)).toHaveAttribute("role", "status");
      expect(screen.getByText("Recorded status: Verified and Stored")).toBeInTheDocument();
      expect(screen.queryByText("All signed")).not.toBeInTheDocument();
      for (const name of ["Chori", "Maya Rios"]) {
        const row = within(screen.getByText(name).closest("div.grid.gap-3.px-4.py-4") as HTMLElement);
        expect(row.getByText("Signed")).toBeInTheDocument();
      }
      expect(JSON.stringify(doc)).toBe(before);
    });
  }

  it.each(["historical Signed", "historical missing participant", "current Pending", "current unknown status"])(
    "retains %s without invalidating coherent current signing", kind => {
      const doc = makeSignedDocument();
      const item = orphan(doc);
      if (kind.startsWith("historical")) {
        doc.splitProposalVersions.push({ ...doc.splitProposalVersions[0], id: "old", versionNumber: 0 });
        item.proposalVersionId = "old";
        if (kind.includes("missing")) delete (item as Partial<Signature>).collaboratorId;
      } else item.status = kind === "current Pending" ? "Pending" : "unknown-status" as Signature["status"];
      doc.splitSignatures.push(item);
      const before = JSON.stringify(doc);
      expect(splitSigningEvidence(doc, "server")).toMatchObject({ signed: true, verified: true, signedCount: 2 });
      expect(buildSplitSheetPdfModel(doc, doc.creatorProfile, undefined, "server")).toMatchObject({ signed: true, verified: true });
      render(<AgreementDetail agreement={documentToAgreement(doc)} viewerProfile={doc.creatorProfile} />);
      expect(screen.getByText("All signed")).toBeInTheDocument();
      expect(screen.queryByText("Evidence incomplete")).not.toBeInTheDocument();
      expect(JSON.stringify(doc)).toBe(before);
    },
  );

  it("resolves creator/party/invite aliases but still rejects duplicate known signatures", () => {
    const doc = makeSignedDocument();
    doc.splitSignatures[0].collaboratorId = doc.data.parties[0].id;
    doc.splitSignatures[1].collaboratorId = doc.data.parties[1].id;
    expect(splitSigningEvidence(doc, "server")).toMatchObject({ signed: true, verified: true, signedCount: 2 });
    doc.splitSignatures.push({ ...doc.splitSignatures[1], id: "duplicate-alias", collaboratorId: doc.collaboratorInvites[0].id });
    const before = JSON.stringify(doc);
    expect(splitSigningEvidence(doc, "server")).toMatchObject({ signed: false, verified: false, signedCount: 1 });
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("keeps local evidence unconfirmed even with server-shaped fields", () => {
    const doc = makeSignedDocument(); doc.splitSignatures.push(orphan(doc));
    const before = JSON.stringify(doc);
    expect(splitSigningEvidence(doc, "local")).toMatchObject({ signed: false, verified: false, signedCount: 0 });
    expect(buildSplitSheetPdfModel(doc, doc.creatorProfile)).toMatchObject({ signed: false, verified: false, signedCount: 0 });
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("does not show All signed for unresolved evidence even before a final recorded status", () => {
    const doc = makeSignedDocument(); doc.status = "Ready to Sign"; doc.splitSignatures.push(orphan(doc));
    const before = JSON.stringify(doc);
    render(<AgreementDetail agreement={documentToAgreement(doc)} viewerProfile={doc.creatorProfile} />);
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(screen.getByText("Evidence incomplete")).toBeInTheDocument();
    expect(screen.queryByText("All signed")).not.toBeInTheDocument();
    expect(JSON.stringify(doc)).toBe(before);
  });
});
