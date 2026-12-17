import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { renderSplitSheetPdf as renderPdf, type SplitPdfAssets, type PdfLayoutItem, type SplitPdfOptions } from "@/lib/splitSheetPdf";
import { buildSplitSheetPdfModel as buildPdfModel, recordDate } from "@/lib/splitSheetPdfModel";
import { documentToAgreement } from "@/lib/splitSheetAgreement";
import { makeSignedDocument as signedDocument } from "@/test/fixtures/splitSheet";
import type { StoredSplitSheetDocument } from "@/components/contract-builder/document";
import type { UserProfile } from "@/lib/userProfile";

const read = (path: string) => new Uint8Array(readFileSync(resolve(path)));
const assets: SplitPdfAssets = {
  regular: read("src/assets/pdf/Arimo-Regular.ttf"), bold: read("src/assets/pdf/Arimo-Bold.ttf"),
  signature: read("src/assets/pdf/NothingYouCouldDo.ttf"), verifiedBadge: read("src/assets/pdf/split-verified-badge.png"), logo: read("src/assets/split-logo.png"),
};
const buildSplitSheetPdfModel = (doc: StoredSplitSheetDocument, viewer: UserProfile) => buildPdfModel(doc, viewer, undefined, "server");
const renderSplitSheetPdf = (doc: StoredSplitSheetDocument, viewer: UserProfile, assets: SplitPdfAssets, exportedAt?: string, options: SplitPdfOptions = {}) =>
  renderPdf(doc, viewer, assets, exportedAt, { evidenceSource: "server", ...options });
const text = (items: PdfLayoutItem[]) => items.filter((item) => item.kind === "text").map((item) => item.text).join("\n");

describe("Studio Record PDF", () => {
  it("omits deferred publishing setup from exports without altering composition shares or stored data", async () => {
    const doc = signedDocument();
    Object.assign(doc.data.parties[0], { publishingStatus: "Co-published", publisherName: "Private Publisher", publisherIpi: "00111222333", publisherContact: "publisher@example.test" });
    const before = JSON.stringify(doc);
    const result = await renderSplitSheetPdf(doc, { ...doc.creatorProfile, publisherName: "Live Account Publisher", publishingShare: "50", adminCollectionShare: "10" }, assets);
    expect(text(result.layout)).not.toMatch(/Private Publisher|Live Account Publisher|00111222333|publisher@example.test|PUBLISHING STATUS|PUBLISHING SHARE|ADMIN COLLECTION SHARE/);
    expect(result.model.people.map(person => person.share)).toEqual([60, 40]);
    expect(JSON.stringify(doc)).toBe(before);
  });
  it("can omit export history without removing signatures, shares or changing the signed record", async () => {
    const doc = signedDocument();
    doc.splitSignatures[0].signerLegalName = "Name At Signing";
    const before = JSON.stringify(doc);
    const reduced = await renderSplitSheetPdf(doc, doc.creatorProfile, assets, undefined, { includeAuditTrail: false });
    const full = await renderSplitSheetPdf(doc, doc.creatorProfile, assets);
    expect(reduced.pageCount).toBeLessThan(full.pageCount);
    expect(text(reduced.layout)).not.toMatch(/Document History|Document history on page 0|Version History/);
    expect(text(reduced.layout)).toContain("History omitted from this export");
    expect(text(reduced.layout)).toContain("FINAL VERSION");
    expect(text(reduced.layout)).toContain("Name At Signing");
    expect(text(reduced.layout)).toContain("60%");
    expect(reduced.model.people).toEqual(full.model.people);
    expect(JSON.stringify(doc)).toBe(before);
  }, 15_000); // Two font-embedded PDFs need extra time on the two-core release builder.
  it("renders the selected font, actual legal names, metadata, signed state and history", async () => {
    const doc = signedDocument();
    doc.data.songTitle = "SAMPLE - Night Swim";
    doc.data.parties[0].legalName = "Christian Andre Carrera";
    doc.splitSignatures[0].signerLegalName = "Christian Andre Carrera";
    doc.auditTrail.push({ timestamp: doc.verifiedAt, actor: "Maya Rios", action: "Signed and verified the split sheet" });
    doc.auditTrail.push({ timestamp: doc.verifiedAt, actor: "Chori", action: '__splitChatMessages:{"body":"private test message"}' });
    const before = JSON.stringify(doc);
    const result = await renderSplitSheetPdf(doc, doc.creatorProfile, assets, "2026-09-09T22:00:00Z");
    const pdf = await PDFDocument.load(result.bytes);
    expect(pdf.getPageCount()).toBe(result.pageCount);
    expect(text(result.layout)).toContain("FINAL VERSION");
    expect(text(result.layout)).toContain("Christian Andre Carrera (Chori)");
    expect(text(result.layout)).toContain("Work & Record Details");
    expect(text(result.layout)).toContain("Document History");
    expect(text(result.layout)).not.toMatch(/Fully Signed|Locked|private test message|__splitChatMessages|Illustrative/);
    expect(JSON.stringify(doc)).toBe(before);
    expect(pdf.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    for (const pill of result.layout.filter((item) => item.kind === "pill")) {
      const label = result.layout.find((item) => item.kind === "text" && item.page === pill.page && item.text === pill.text && Math.abs(item.y+item.height/2-pill.y-pill.height/2)<1);
      expect(label, pill.text).toBeDefined();
      expect(label.x+label.width/2).toBeCloseTo(pill.x+pill.width/2, 3);
    }
    if (process.env.SPLIT_PDF_QA_OUTPUT) writeFileSync(process.env.SPLIT_PDF_QA_OUTPUT, result.bytes);
  });

  it("does not certify drafts, incomplete signatures, stale signatures or synthetic legacy signatures", async () => {
    const doc = signedDocument();
    doc.status = "Draft";
    expect(buildSplitSheetPdfModel(doc, doc.creatorProfile).signed).toBe(false);
    doc.status = "Verified and Stored";
    doc.splitSignatures[1].proposalVersionId = "old-proposal";
    expect(buildSplitSheetPdfModel(doc, doc.creatorProfile).signed).toBe(false);
    doc.splitSignatures = [];
    const agreement = documentToAgreement(doc);
    expect(agreement.exportDocument.splitSignatures).toEqual([]);
    expect(buildSplitSheetPdfModel(agreement.document, doc.creatorProfile).signed).toBe(false);
    const result = await renderSplitSheetPdf(doc, doc.creatorProfile, assets);
    expect(result.model.verified).toBe(false);
    expect(text(result.layout)).not.toContain("FINAL VERSION");
    expect(text(result.layout)).not.toContain("Signed. Verified by SPLIT.");
  });

  it("exports stored collaborator PRO/IPI and preserves leading zeroes", async () => {
    const doc = signedDocument();
    Object.assign(doc.data.parties[0], { proAffiliation: "ASCAP", ipiNumber: "00123456789" });
    Object.assign(doc.data.parties[1], { proAffiliation: "Other", customProName: "Independent Writers Society", ipiNumber: "00012345678" });
    const result = await renderSplitSheetPdf(doc, { ...doc.creatorProfile, proAffiliation: "Unrelated current PRO", ipiNumber: "99999999999" }, assets);
    expect(text(result.layout)).toContain("ASCAP");
    expect(text(result.layout)).toContain("00123456789");
    expect(text(result.layout)).toContain("Independent Writers Society");
    expect(text(result.layout)).toContain("00012345678");
    expect(text(result.layout)).not.toContain("Unrelated current PRO");
    expect(text(result.layout)).not.toContain("99999999999");
  });

  it.each(["local", "legacy"] as const)("labels %s signing evidence without drawing inferred signatures", async (kind) => {
    const doc = signedDocument();
    doc.splitSignatures[0].signerLegalName = "Name At Signing";
    if (kind === "legacy") doc.splitSignatures.forEach(signature => { signature.signatureMethod = "SPLIT beta acknowledgement"; });
    const before = JSON.stringify(doc);
    const result = await renderSplitSheetPdf(doc, doc.creatorProfile, assets, undefined, { evidenceSource: kind === "local" ? "local" : "server" });
    expect(result.model).toMatchObject({ signedCount: 0, signed: false, verified: false });
    expect(text(result.layout)).toContain("Unverified signing record");
    expect(text(result.layout)).toContain("Name At Signing (Chori)");
    expect(text(result.layout)).toContain("RECORDED STATUS");
    expect(text(result.layout)).not.toMatch(/FINAL VERSION|Signed\. Verified by SPLIT\./);
    expect(result.layout.filter(item => item.text === "Unverified signing record")).toHaveLength(2);
    const notice = result.layout.find(item => item.kind === "text" && item.text.startsWith(kind === "local" ? "Local copy." : "Signing evidence incomplete."));
    const history = result.layout.find(item => item.kind === "text" && item.text.startsWith("Document history on page"));
    expect(notice).toBeDefined(); expect(history).toBeDefined();
    expect(notice.x + notice.width + 8).toBeLessThan(history.x);
    expect(JSON.stringify(doc)).toBe(before);
    const output = kind === "local" ? process.env.SPLIT_PDF_QA_LOCAL : process.env.SPLIT_PDF_QA_LEGACY;
    if (output) writeFileSync(output, result.bytes);
  });

  it("keeps signing snapshots and does not guess missing legal names", () => {
    const doc = signedDocument();
    doc.splitSignatures[0].signerLegalName = "Name At Signing";
    doc.data.parties[0].legalName = "Changed Later";
    doc.data.parties[1].legalName = "";
    doc.splitSignatures[1].signerLegalName = "";
    const model = buildSplitSheetPdfModel(doc, doc.creatorProfile);
    expect(model.people[0].legal).toBe("Name At Signing");
    expect(model.people[1].name).toContain("legal name not recorded");
    expect(model.people[1].legal).toBe("");
  });

  it("does not certify or typeset a control-only legal snapshot as a signature", async () => {
    const doc = signedDocument(); doc.splitSignatures[0].signerLegalName = "\u0001";
    const before = JSON.stringify(doc);
    const result = await renderSplitSheetPdf(doc, doc.creatorProfile, assets);
    expect(result.model).toMatchObject({ signed: false, verified: false, signedCount: 1 });
    expect(result.model.people[0]).toMatchObject({ legal: "", confirmed: false });
    expect(text(result.layout)).toContain("Chori (legal name not recorded)");
    expect(text(result.layout)).toContain("Unverified signing record");
    expect(text(result.layout)).toContain("Signing evidence incomplete. Not certified.");
    expect(text(result.layout)).not.toMatch(/FINAL VERSION|Signed\. Verified by SPLIT\./);
    expect(JSON.stringify(doc)).toBe(before);
    if (process.env.SPLIT_PDF_QA_CONTROL_NAME) writeFileSync(process.env.SPLIT_PDF_QA_CONTROL_NAME, result.bytes);
  });

  it("uses current proposal shares and rejects missing allocations as final", () => {
    const doc = signedDocument();
    doc.data.parties[0].percent = 1;
    expect(buildSplitSheetPdfModel(doc, doc.creatorProfile).people[0].share).toBe(60);
    doc.splitProposalVersions[0].allocations.pop();
    expect(buildSplitSheetPdfModel(doc, doc.creatorProfile).signed).toBe(false);
  });

  it.each(["unknown", "minimal", "missing"] as const)("does not certify an extra current %s Signed record in actual PDF bytes", async kind => {
    const doc = signedDocument();
    const extra = kind === "unknown" ? { ...doc.splitSignatures[1], id: "orphan", collaboratorId: "unknown-party" } : {
      id: "orphan", proposalVersionId: doc.currentProposalId!, collaboratorId: "unknown-party", status: "Signed" as const,
    } as StoredSplitSheetDocument["splitSignatures"][number];
    if (kind === "missing") delete (extra as Partial<typeof extra>).collaboratorId;
    doc.splitSignatures.push(extra);
    const before = JSON.stringify(doc);
    const result = await renderSplitSheetPdf(doc, doc.creatorProfile, assets);
    expect(result.model).toMatchObject({ signed: false, verified: false, signedCount: 2 });
    expect(result.model.people).toHaveLength(2);
    expect(result.model.people.every(person => person.confirmed)).toBe(true);
    const pdf = await PDFDocument.load(result.bytes);
    expect(pdf.getSubject()).toBe("Not a final signed record");
    expect(text(result.layout)).toContain("2 / 2");
    expect(text(result.layout)).toContain("Evidence incomplete");
    expect(text(result.layout)).toContain("NOT FINAL");
    expect(text(result.layout)).toContain("Signing evidence incomplete. Not certified.");
    expect(text(result.layout)).toContain("RECORDED STATUS");
    expect(text(result.layout)).toContain("Verified and Stored");
    expect(text(result.layout)).not.toMatch(/FINAL VERSION|Signed\. Verified by SPLIT\.|All collaborators signed/);
    expect(JSON.stringify(doc)).toBe(before);
    if (kind === "unknown" && process.env.SPLIT_PDF_QA_ORPHAN) writeFileSync(process.env.SPLIT_PDF_QA_ORPHAN, result.bytes);
  });

  it("preserves accented names and calendar dates", async () => {
    const doc = signedDocument(); doc.data.songTitle = "Canción del Niño"; doc.data.parties[1].legalName = "María José Núñez";
    doc.splitSignatures[1].signerLegalName = "María José Núñez";
    const result = await renderSplitSheetPdf(doc, doc.creatorProfile, assets);
    expect(text(result.layout)).toContain("María José Núñez");
    expect(text(result.layout)).toContain("Canción del Niño");
    expect(recordDate("2026-08-19")).toBe("Aug 19, 2026");
  });

  it("paginates many people, proposals, multi-day history and oversized entries without losing text", async () => {
    const doc = signedDocument();
    doc.data.parties = Array.from({ length: 12 }, (_, i) => ({ ...doc.data.parties[1], id: `party-${i}`, legalName: `Collaborator ${i} With A Long Legal Name`, percent: i === 11 ? 8.37 : 8.33, isCurrentUser: i === 0 }));
    doc.data.workNotes = "Detailed work notes and provenance. ".repeat(100);
    doc.splitProposalVersions = Array.from({ length: 8 }, (_, i) => ({ ...doc.splitProposalVersions[0], id: `proposal-${i}`, versionNumber: i+1 }));
    doc.currentProposalId = "proposal-7";
    doc.auditTrail = Array.from({ length: 55 }, (_, i) => ({ timestamp: `2026-08-${i<25 ? "20" : "21"}T13:12:00Z`, actor: "Maya Rios", action: `Event ${i}: ` + (i === 10 ? "Extremely long audit entry. ".repeat(180) : "Created a counter proposal") }));
    const result = await renderSplitSheetPdf(doc, doc.creatorProfile, assets);
    expect(result.pageCount).toBeGreaterThan(8);
    expect(text(result.layout)).toContain("Event 54:");
    expect(text(result.layout)).toContain("Aug 21, 2026");
    const activityText = result.layout.filter((item) => item.kind === "text" && item.text !== "ACTIVITY" && Math.abs(item.x - 124) < .01).map((item) => item.text).join(" ");
    expect(activityText.match(/Extremely long audit entry\./g)?.length).toBe(180);
    expect(text(result.layout)).toContain("Collaborator 11 With A Long Legal Name");
    for (const row of result.layout.filter((item) => item.kind === "row")) {
      const pill = result.layout.find((item) => item.kind === "pill" && item.page === row.page && item.x === 492 && item.y >= row.y && item.y < row.y+row.height);
      expect(pill).toBeDefined();
      expect(pill.y-row.y).toBeCloseTo(row.y+row.height-pill.y-pill.height, 5);
    }
    if (process.env.SPLIT_PDF_QA_STRESS) writeFileSync(process.env.SPLIT_PDF_QA_STRESS, result.bytes);
  }, 20000);
});
