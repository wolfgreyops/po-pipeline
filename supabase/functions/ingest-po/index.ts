import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { extractText, getDocumentProxy } from "npm:unpdf";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-webhook-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const INTERNAL_DOMAIN = "613originals.com";
const SHIPPING_EMAIL = "shipping@613originals.com";

// Security banner patterns to strip from notes
const SECURITY_BANNERS = [
  /^IMPORTANT:\s*This email is from outside.*?(?:\n|\r\n?){1,3}/is,
  /^\[EXTERNAL\].*?(?:\n|\r\n?){1,3}/is,
  /^CAUTION:\s*This email originated.*?(?:\n|\r\n?){1,3}/is,
  /^WARNING:\s*This message is from an external sender.*?(?:\n|\r\n?){1,3}/is,
];

function stripSecurityBanner(text: string): string {
  let cleaned = text.trim();
  for (const pattern of SECURITY_BANNERS) {
    cleaned = cleaned.replace(pattern, "");
  }
  return cleaned.trim();
}

// Map known domains to company names
const DOMAIN_TO_COMPANY: Record<string, string> = {
  "bamko.net": "BAMKO",
};

function extractCompanyFromEmail(email: string, fromName?: string): string {
  // Check known domain mappings first
  const emailLower = email.toLowerCase();
  for (const [domain, company] of Object.entries(DOMAIN_TO_COMPANY)) {
    if (emailLower.endsWith(`@${domain}`) || emailLower.includes(`@${domain}`)) {
      return company;
    }
  }

  // If we have a real from_name that isn't just an email address, use it
  if (fromName && !fromName.includes("@") && fromName.trim().length > 0) {
    return fromName.trim();
  }

  // Extract domain and derive company name
  const match = email.match(/@([^.]+)\./);
  if (match) {
    const domain = match[1].toLowerCase();
    // Skip generic email providers
    const generic = ["gmail", "yahoo", "hotmail", "outlook", "aol", "icloud", "protonmail", "mail", "live", "msn"];
    if (!generic.includes(domain)) {
      return domain.toUpperCase();
    }
  }

  // Fallback to the email address itself
  return email;
}

function isActualPO(subject: string): boolean {
  const patterns = [
    /\bPO\s*[#-]\s*\w/i,
    /\bPO\s+\d/i,
    /\bP\.O\.\s*/i,
    /\bPurchase\s*Order\b/i,
    /\bPO\b(?!\w)/,
  ];
  return patterns.some(p => p.test(subject));
}

function extractPoNumber(subject: string): string {
  const patterns = [
    /PO\s*#\s*([A-Z]?\d[\w-]*)/i,
    /PO\s*-\s*([A-Z]?\d[\w-]*)/i,
    /P\.?O\.?\s*#?\s*([A-Z]?\d[\w-]*)/i,
    /Purchase\s*Order\s*[#:]?\s*([A-Z]?\d[\w-]*)/i,
  ];
  for (const p of patterns) {
    const m = subject.match(p);
    if (m) return m[1];
  }
  return subject.trim();
}

function isInternal(email: string): boolean {
  return email.toLowerCase().includes(INTERNAL_DOMAIN);
}

function isShipping(email: string): boolean {
  return email.toLowerCase().includes(SHIPPING_EMAIL);
}

function isBlanksTrackingEmail(subject: string, body: string): boolean {
  const text = `${subject} ${body}`.toLowerCase();
  return text.includes("blanks") && text.includes("tracking");
}

function isTrackingEmail(subject: string, body: string): boolean {
  const text = `${subject} ${body}`.toLowerCase();
  return text.includes("tracking") || text.includes("shipped") || text.includes("shipment");
}

function guessPriority(subject: string, body: string): string {
  const text = `${subject} ${body}`.toLowerCase();
  if (text.includes("urgent") || text.includes("rush") || text.includes("asap")) return "urgent";
  if (text.includes("low priority") || text.includes("no rush")) return "low";
  return "normal";
}

function extractAmount(body: string): number {
  const m = body.match(/\$([\d,]+\.?\d*)/g);
  if (m && m.length > 0) {
    const amounts = m.map(s => parseFloat(s.replace(/[$,]/g, "")));
    return Math.max(...amounts);
  }
  return 0;
}

function extractLineItems(body: string): number {
  const m = body.match(/(\d+)\s*(items?|lines?|pieces?|pcs|qty|units?)/i);
  if (m) return parseInt(m[1]);
  return 1;
}

// PDF text extraction
async function extractPdfText(bytes: Uint8Array): Promise<string> {
  try {
    const pdf = await getDocumentProxy(bytes);
    const { text } = await extractText(pdf, { mergePages: true });
    return text;
  } catch (err) {
    console.error("PDF text extraction failed:", err);
    return "";
  }
}

function extractCompanyFromPdf(text: string): string | null {
  // BAMKO POs: company name is first non-empty line after "Shipping Addresses" (skipping column headers)
  const shippingIdx = text.indexOf("Shipping Addresses");
  if (shippingIdx >= 0) {
    const after = text.substring(shippingIdx + 18);
    const lines = after.split(/\n/).map(l => l.trim()).filter(l => l.length > 0);
    // Skip PDF table column headers that may appear between label and address
    const skipHeaders = ["Item#", "Item", "Item Description", "PO Quantity", "Unit Cost", "Total"];
    for (const line of lines) {
      if (skipHeaders.includes(line)) continue;
      if (line.length > 2 && /[A-Za-z]/.test(line)) {
        return line;
      }
    }
  }
  // Fallback: look for "Bill To" / "Sold To" patterns
  const billTo = text.match(/(?:Bill\s*To|Sold\s*To|Ship\s*To)[:\s]*\n?\s*([A-Z][A-Za-z0-9\s&.,'\-]+)/i);
  if (billTo) return billTo[1].trim().split("\n")[0].trim();
  return null;
}

function extractTotalFromPdf(text: string): number {
  // Look for Grand Total or PO Amount followed by a dollar value
  const grandTotal = text.match(/(?:Grand\s*Total|PO\s*Amount)[:\s]*\$?([\d,]+\.?\d*)/i);
  if (grandTotal) {
    return parseFloat(grandTotal[1].replace(/,/g, ""));
  }
  // Fallback: last dollar amount in the document (typically the grand total)
  const amounts = [...text.matchAll(/\$([\d,]+\.\d+)/g)]
    .map(m => parseFloat(m[1].replace(/,/g, "")));
  if (amounts.length > 0) {
    return amounts[amounts.length - 1];
  }
  return 0;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "POST only" }), {
      status: 405,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  try {
    const payload = await req.json();

    const subject = payload.subject || payload.Subject || "";
    const senderName = payload.customer_name || payload.from_name || payload.From || "";
    const senderEmail = payload.source_email || payload.from_email || payload.SenderAddress || "";
    const body = payload.body || payload.notes || payload.BodyPreview || payload.Body || "";
    const receivedDate = payload.received_date || payload.ReceivedDateTime || new Date().toISOString();

    // Validate this is actually a PO email
    if (!payload.po_number && !isActualPO(subject)) {
      return new Response(JSON.stringify({ status: "skipped", reason: "Subject does not match PO pattern", subject }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const poNumber = payload.po_number || extractPoNumber(subject);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Internal emails: shipping@ can trigger stage changes, everything else skipped
    if (isInternal(senderEmail) && !payload.po_number) {
      if (isShipping(senderEmail)) {
        const { data: existing } = await supabase
          .from("purchase_orders")
          .select("id, stage")
          .eq("po_number", poNumber)
          .maybeSingle();

        if (existing) {
          // Blanks tracking → move to blanks_received (unless already past that stage)
          if (isBlanksTrackingEmail(subject, body) && !["blanks_received", "in_production", "shipped", "fulfilled"].includes(existing.stage)) {
            const { error } = await supabase
              .from("purchase_orders")
              .update({ stage: "blanks_received", updated_at: new Date().toISOString() })
              .eq("id", existing.id);
            if (error) throw error;
            return new Response(JSON.stringify({ status: "updated", action: "moved_to_blanks_received", po_number: poNumber, id: existing.id }), {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }

          // General shipping tracking → move to shipped
          if (isTrackingEmail(subject, body) && !["shipped", "fulfilled"].includes(existing.stage)) {
            const { error } = await supabase
              .from("purchase_orders")
              .update({ stage: "shipped", updated_at: new Date().toISOString() })
              .eq("id", existing.id);
            if (error) throw error;
            return new Response(JSON.stringify({ status: "updated", action: "moved_to_shipped", po_number: poNumber, id: existing.id }), {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
        }
      }
      return new Response(JSON.stringify({ status: "skipped", reason: "Internal email", sender: senderEmail }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // External emails below
    const priority = payload.priority || guessPriority(subject, body);
    const totalAmount = payload.total_amount || extractAmount(body);
    const lineItems = payload.line_items_count || extractLineItems(body);

    // Extract company name from email domain or from_name
    const customerName = extractCompanyFromEmail(senderEmail, senderName);

    // Clean up notes by stripping security banners
    const cleanedNotes = stripSecurityBanner(body);

    // Handle attachments + PDF text extraction
    let attachmentUrl: string | null = null;
    let pdfCompany: string | null = null;
    let pdfTotal = 0;
    const attachments = payload.attachments || payload.Attachments || [];

    if (attachments.length > 0) {
      const att = attachments[0];
      const fileName = att.Name || att.name || `${poNumber}.pdf`;
      const contentBytes = att.ContentBytes || att.contentBytes || att.content;

      if (contentBytes) {
        const binaryString = atob(contentBytes);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) {
          bytes[i] = binaryString.charCodeAt(i);
        }

        const ext = fileName.split(".").pop()?.toLowerCase() || "pdf";
        const contentTypes: Record<string, string> = {
          pdf: "application/pdf",
          xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          xls: "application/vnd.ms-excel",
          doc: "application/msword",
          docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
        };
        const contentType = contentTypes[ext] || "application/octet-stream";

        // Extract text from PDFs to get company name and total
        if (ext === "pdf") {
          try {
            const pdfText = await extractPdfText(bytes);
            if (pdfText) {
              pdfCompany = extractCompanyFromPdf(pdfText);
              pdfTotal = extractTotalFromPdf(pdfText);
            }
          } catch (err) {
            console.error("PDF parsing error:", err);
          }
        }

        const storagePath = `${poNumber}/${fileName}`;
        const { error: uploadError } = await supabase.storage
          .from("po-attachments")
          .upload(storagePath, bytes, { contentType, upsert: true });

        if (!uploadError) {
          const { data: urlData } = supabase.storage
            .from("po-attachments")
            .getPublicUrl(storagePath);
          attachmentUrl = urlData.publicUrl;
        } else {
          console.error("Upload error:", uploadError);
        }
      }
    }

    // Use PDF-extracted values if available, otherwise fall back to email-based extraction
    const finalCustomerName = pdfCompany || customerName;
    const finalTotalAmount = pdfTotal > 0 ? pdfTotal : totalAmount;

    // Check for duplicate
    const { data: existing } = await supabase
      .from("purchase_orders")
      .select("id, stage")
      .eq("po_number", poNumber)
      .maybeSingle();

    if (existing) {
      return new Response(JSON.stringify({ status: "duplicate", po_number: poNumber, id: existing.id }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Create new PO
    const { data, error } = await supabase
      .from("purchase_orders")
      .insert({
        po_number: poNumber,
        customer_name: finalCustomerName,
        source_email: senderEmail,
        total_amount: finalTotalAmount,
        line_items_count: lineItems,
        priority,
        stage: "new",
        received_date: receivedDate,
        notes: cleanedNotes.substring(0, 2000),
        attachment_url: attachmentUrl,
      })
      .select()
      .single();

    if (error) throw error;

    return new Response(JSON.stringify({ status: "created", po: data }), {
      status: 201,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
