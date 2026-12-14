import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const schema = {
  name: "purchase_receipt",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      supplier_name: { type: ["string", "null"] },
      document_number: { type: ["string", "null"] },
      document_date: { type: ["string", "null"], description: "Fecha YYYY-MM-DD si puede leerse sin duda" },
      currency: { type: ["string", "null"] },
      document_total: { type: ["number", "null"] },
      items: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            description: { type: "string" },
            quantity: { type: ["number", "null"] },
            unit_price: { type: ["number", "null"] },
            line_total: { type: ["number", "null"] },
            confidence: { type: "number" },
            needs_review: { type: "boolean" },
            review_reason: { type: ["string", "null"] }
          },
          required: ["description", "quantity", "unit_price", "line_total", "confidence", "needs_review", "review_reason"]
        }
      },
      notes: { type: "array", items: { type: "string" } }
    },
    required: ["supplier_name", "document_number", "document_date", "currency", "document_total", "items", "notes"]
  }
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return Response.json({ error: "Método no permitido" }, { status: 405, headers: cors });

  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) return Response.json({ error: "Falta configurar OPENAI_API_KEY en los secretos de Supabase TEST." }, { status: 503, headers: cors });

  try {
    const body = await req.json();
    const imageBase64 = body?.image_base64;
    const mimeType = body?.mime_type;
    if (typeof imageBase64 !== "string" || imageBase64.length < 100) {
      return Response.json({ error: "No se recibió una imagen válida." }, { status: 400, headers: cors });
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
      return Response.json({ error: "Formato no compatible. Usa JPG, PNG o WEBP." }, { status: 415, headers: cors });
    }
    if (imageBase64.length > 14_000_000) {
      return Response.json({ error: "La imagen supera el tamaño permitido. Reduce su resolución e inténtalo otra vez." }, { status: 413, headers: cors });
    }

    const prompt = `Analiza visualmente esta boleta o factura de compra. Transcribe SOLO lo que realmente aparece.
Lee las columnas respetando su posición: cantidad, descripción, precio unitario e importe de línea. No confundas el precio unitario con el total de línea.
No inventes datos ni completes cantidades por intuición. Si una cantidad, precio o importe no se distingue, devuelve null en ese campo y marca needs_review=true.
Cada producto físico debe ser una fila independiente, conservando descripción fiel, marca, tamaño y presentación. No unas productos distintos.
Ignora encabezados, medios de pago y textos promocionales como productos. El total del documento debe leerse del total impreso, no calcularse sustituyendo el valor impreso.
Usa moneda PEN para soles cuando corresponda. Convierte la fecha a YYYY-MM-DD solo si la fecha completa es legible; de lo contrario null.
Comprueba internamente si cantidad × precio unitario coincide con el importe de línea. Si hay discrepancia, marca revisión y explica brevemente.
confidence debe ser un número entre 0 y 1. En notes incluye discrepancias, texto ilegible o cualquier duda. Nunca adivines.`;

    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        temperature: 0,
        response_format: { type: "json_schema", json_schema: schema },
        messages: [
          { role: "system", content: "Eres un asistente especializado en lectura documental contable. La precisión importa más que completar todos los campos." },
          { role: "user", content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:${mimeType};base64,${imageBase64}`, detail: "high" } }
          ]}
        ]
      })
    });

    const result = await response.json();
    if (!response.ok) {
      console.error("Vision provider error", response.status, result?.error?.message);
      return Response.json({ error: "El servicio de lectura inteligente no pudo procesar la imagen. Inténtalo nuevamente." }, { status: 502, headers: cors });
    }
    const content = result?.choices?.[0]?.message?.content;
    if (!content) return Response.json({ error: "La lectura no devolvió datos estructurados." }, { status: 502, headers: cors });
    const parsed = JSON.parse(content);
    parsed.items = (parsed.items || []).map((item: Record<string, unknown>) => {
      const qty = typeof item.quantity === "number" ? item.quantity : null;
      const unit = typeof item.unit_price === "number" ? item.unit_price : null;
      const total = typeof item.line_total === "number" ? item.line_total : null;
      const mismatch = qty !== null && unit !== null && total !== null && Math.abs(qty * unit - total) > 0.06;
      return { ...item, needs_review: Boolean(item.needs_review) || qty === null || total === null || mismatch || Number(item.confidence) < 0.78,
        review_reason: mismatch ? "Cantidad × precio unitario no coincide con el importe." : item.review_reason };
    });
    return Response.json(parsed, { headers: { ...cors, "Content-Type": "application/json" } });
  } catch (error) {
    console.error("Receipt vision processing error", error);
    return Response.json({ error: "No se pudo analizar la boleta. Verifica que la imagen sea clara." }, { status: 500, headers: cors });
  }
});