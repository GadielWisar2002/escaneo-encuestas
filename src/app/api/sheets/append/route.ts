import { NextRequest, NextResponse } from "next/server";
import destinationsConfig from "../../../../../destinations.json";
import { validarEncabezados, appendFilas, linkAHoja, ErrorSheets } from "@/lib/sheets";
import { buscarPorHash, registrarEncuesta } from "@/lib/supabase";

type DestinoConfig = { sheetTab: string; locationField: string; writeRange: string; columns: string[] };
const destinations = destinationsConfig as Record<string, DestinoConfig>;

type Body = {
  destino: "GUBERNATURA" | "ALCALDES" | "ALCALDES_OTROS_ESTADOS";
  columnas: string[];
  matriz: string[][];
  hash?: string;
  fecha?: string;
  encuestadora?: string;
  metodologia?: string;
  ubicacion?: string;
  forzar?: boolean; // subir aunque la imagen ya esté registrada
};

export async function POST(req: NextRequest) {
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Body inválido, se esperaba JSON." }, { status: 400 });
  }

  const cfg = destinations[body.destino];
  if (!cfg) {
    return NextResponse.json({ error: `Destino desconocido: ${body.destino}` }, { status: 400 });
  }

  const columnasEsperadas = cfg.columns;
  const columnasIguales =
    Array.isArray(body.columnas) &&
    body.columnas.length === columnasEsperadas.length &&
    body.columnas.every((c, i) => c === columnasEsperadas[i]);
  if (!columnasIguales) {
    return NextResponse.json(
      { error: "Las columnas enviadas no coinciden con destinations.json. Recarga y vuelve a intentar." },
      { status: 400 },
    );
  }

  if (!Array.isArray(body.matriz) || body.matriz.length === 0) {
    return NextResponse.json({ error: "No hay filas para subir." }, { status: 400 });
  }
  if (body.matriz.some((fila) => fila.length !== columnasEsperadas.length)) {
    return NextResponse.json({ error: "Alguna fila no tiene el número correcto de columnas." }, { status: 400 });
  }

  // Antes de tocar el Sheet: si esta misma imagen ya se subió, no se vuelve a agregar a la hoja
  // (pasaba al regresar a una imagen ya subida o al tener la misma imagen dos veces en la cola).
  if (body.hash && !body.forzar) {
    try {
      const previo = await buscarPorHash(body.hash);
      if (previo) {
        return NextResponse.json(
          {
            duplicado: true,
            error: "Esta imagen ya se había subido; no se agregó otra vez a la hoja.",
            registroPrevio: {
              fecha: previo.fecha,
              encuestadora: previo.encuestadora,
              destino: previo.destino,
              sheetLink: previo.sheet_link,
              creadoEn: previo.creado_en,
            },
          },
          { status: 409 },
        );
      }
    } catch (err) {
      // Best-effort, igual que en /api/scan: si Supabase falla no se bloquea la subida.
      console.error("No se pudo verificar duplicados en Supabase antes de subir:", err);
    }
  }

  try {
    await validarEncabezados(cfg.sheetTab, columnasEsperadas);
    const { updatedRange, updatedRows, gid } = await appendFilas(cfg.sheetTab, body.matriz);
    const primeraCelda = updatedRange.split("!")[1]?.split(":")[0];
    const link = linkAHoja(process.env.GOOGLE_SHEET_ID, gid, primeraCelda);

    let avisoSupabase: string | undefined;
    if (body.hash) {
      try {
        await registrarEncuesta({
          hash_imagen: body.hash,
          destino: body.destino,
          sheet_tab: cfg.sheetTab,
          fecha: body.fecha ?? "",
          encuestadora: body.encuestadora ?? "",
          metodologia: body.metodologia ?? "",
          ubicacion: body.ubicacion ?? "",
          columnas: body.columnas,
          filas: body.matriz,
          sheet_link: link,
        });
      } catch (err) {
        // El Sheet ya quedó actualizado (fuente de verdad para el equipo);
        // un fallo en el respaldo/duplicados de Supabase no debe tumbar la
        // subida, pero sí avisarse.
        console.error("No se pudo guardar el respaldo en Supabase:", err);
        const yaExistia = (err as { code?: string })?.code === "23505";
        avisoSupabase = yaExistia
          ? "Se subió a Google Sheets. Esta imagen ya tenía su respaldo en Supabase, así que no se duplicó ahí; revisa que las filas no hayan quedado repetidas en la hoja."
          : "Se subió a Google Sheets, pero no se pudo guardar el respaldo en Supabase.";
      }
    }

    return NextResponse.json({ ok: true, updatedRows, link, sheetTab: cfg.sheetTab, avisoSupabase });
  } catch (err) {
    if (err instanceof ErrorSheets) {
      const status =
        err.codigo === "sin_credenciales" ? 500 : err.codigo === "pestana_no_encontrada" ? 404 : 409;
      return NextResponse.json({ error: err.message, codigo: err.codigo }, { status });
    }
    console.error(err);
    return NextResponse.json({ error: "Error inesperado al subir a Google Sheets." }, { status: 500 });
  }
}
