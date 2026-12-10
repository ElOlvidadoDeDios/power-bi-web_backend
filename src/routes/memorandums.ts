// D:\Proyectos\power-bi-web_backend\src\routes\memorandums.ts
import { Router, type Request, type Response, type IRouter } from "express";
import crypto from "crypto";
import sql from "mssql";
import nodemailer from "nodemailer";
import { MongoClient } from "mongodb";
import { pool } from "../lib/db";
import { AGENCY_NAMES } from "../lib/agencies";
import { requireAuth, requireScope } from "../middlewares/auth";
import { PDFDocument, StandardFonts, rgb, type PDFFont } from "pdf-lib";

const router: IRouter = Router();

export interface ReglaIndicadorMemo {
  habilitado: boolean;
  modo: "MONTO" | "PORCENTAJE" | "CANTIDAD";
  comparador: "MENOR_QUE" | "MAYOR_QUE";
  umbral: number;
  etiquetaMeta?: string;
}

export interface ConfigMemorandums {
  prefijoCorrelativo: string;
  correlativoInicial: number;
  remitenteNombre: string;
  remitenteCargo: string;
  asuntoPlantilla: string;
  observacionAdicional: string;
  reglasAsesor: {
    operaciones: ReglaIndicadorMemo;
    crecimiento: ReglaIndicadorMemo;
    moraPiso0: ReglaIndicadorMemo;
    moraDeficiente: ReglaIndicadorMemo;
    productividad: ReglaIndicadorMemo;
    cartera: ReglaIndicadorMemo;
    fstpd: ReglaIndicadorMemo;
  };
  reglasAdmin: {
    operaciones: ReglaIndicadorMemo;
    crecimiento: ReglaIndicadorMemo;
    moraPiso0: ReglaIndicadorMemo;
    moraDeficiente: ReglaIndicadorMemo;
    productividad: ReglaIndicadorMemo;
    cartera: ReglaIndicadorMemo;
    fstpd: ReglaIndicadorMemo;
  };
}

interface MailSessionEntry {
  sessionId: string;
  email: string;
  password: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  createdAt: number;
  expiresAt: number;
}

const MAIL_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutos
const mailSessions = new Map<string, MailSessionEntry>();

// Limpieza periódica cada 5 minutos para liberar memoria de sesiones expiradas
setInterval(() => {
  const ahora = Date.now();
  for (const [sid, entry] of mailSessions.entries()) {
    if (entry.expiresAt <= ahora) {
      mailSessions.delete(sid);
    }
  }
}, 5 * 60 * 1000).unref();

function getActiveMailSession(sessionId?: string): MailSessionEntry | null {
  const id = String(sessionId || "").trim();
  if (!id) return null;
  const entry = mailSessions.get(id);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    mailSessions.delete(id);
    return null;
  }
  return entry;
}

let mongoClientSingleton: MongoClient | null = null;
async function getMongoUsersCollection() {
  const uri = String(process.env.MONGO_URI || "mongodb://192.168.3.206:27017").trim();
  const dbName = String(process.env.MONGO_DB_NAME || "solicitudes_credito").trim();
  if (!mongoClientSingleton) {
    mongoClientSingleton = new MongoClient(uri, { serverSelectionTimeoutMS: 4000 });
    await mongoClientSingleton.connect();
  }
  return mongoClientSingleton.db(dbName).collection("users");
}

function normalizarTextoPlano(val: unknown): string {
  return String(val || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

function claveTokensOrdenados(val: unknown): string {
  const norm = normalizarTextoPlano(val);
  if (!norm) return "";
  return norm
    .split(" ")
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b))
    .join(" ");
}

async function buscarCorreosEnMongoUsers(candidatos: any[]) {
  const resultadoPorId = new Map<string, string>();
  try {
    const col = await getMongoUsersCollection();
    const docs = await col
      .find(
        { email: { $exists: true, $ne: "" } },
        { projection: { email: 1, razon: 1, dni: 1, user: 1, status: 1 } }
      )
      .toArray();

    const porEmailExacto = new Map<string, string>();
    const porClaveOrdenada = new Map<string, string>();
    const porNormPlano = new Map<string, string>();

    for (const d of docs) {
      const mail = String(d.email || "").trim().toLowerCase();
      if (!mail) continue;
      porEmailExacto.set(mail, mail);

      const razonNorm = normalizarTextoPlano(d.razon);
      if (razonNorm) porNormPlano.set(razonNorm, mail);

      const claveRazon = claveTokensOrdenados(d.razon);
      if (claveRazon && !porClaveOrdenada.has(claveRazon)) {
        porClaveOrdenada.set(claveRazon, mail);
      }
    }

    for (const item of candidatos) {
      const id = String(item.id || "");
      const actual = String(item.correoCorporativo || "").trim().toLowerCase();
      if (actual) {
        resultadoPorId.set(id, actual);
        continue;
      }

      const nombrePlano = normalizarTextoPlano(item.nombre);
      const claveNombre = claveTokensOrdenados(item.nombre);

      const match =
        (nombrePlano && porNormPlano.get(nombrePlano)) ||
        (claveNombre && porClaveOrdenada.get(claveNombre)) ||
        "";

      if (match) {
        resultadoPorId.set(id, match);
      }
    }
  } catch (mongoErr) {
    console.warn("Aviso consultando correos en MongoDB users:", mongoErr);
  }
  return resultadoPorId;
}

async function resolverCorreoRemitenteMongo(params: {
  email?: string;
  dni?: string;
  userCode?: string;
  razon?: string;
}): Promise<string> {
  const emailDirecto = String(params.email || "").trim().toLowerCase();
  if (emailDirecto) return emailDirecto;

  try {
    const col = await getMongoUsersCollection();
    const queryOr: any[] = [];
    if (params.dni) queryOr.push({ dni: String(params.dni).trim() });
    if (params.userCode) {
      queryOr.push({ user: String(params.userCode).trim().toUpperCase() });
    }
    if (queryOr.length > 0) {
      const doc = await col.findOne(
        { $or: queryOr, email: { $exists: true, $ne: "" } },
        { projection: { email: 1, razon: 1 } }
      );
      if (doc?.email) return String(doc.email).trim().toLowerCase();
    }

    if (params.razon) {
      const claveTarget = claveTokensOrdenados(params.razon);
      const docs = await col
        .find({ email: { $exists: true, $ne: "" } }, { projection: { email: 1, razon: 1 } })
        .toArray();
      const found = docs.find((d) => claveTokensOrdenados(d.razon) === claveTarget);
      if (found?.email) return String(found.email).trim().toLowerCase();
    }
  } catch (err) {
    console.warn("Aviso resolviendo correo remitente en MongoDB:", err);
  }
  return "";
}

let schemaMemoEnsured = false;

export function buildDefaultConfigMemorandums(): ConfigMemorandums {
  return {
    prefijoCorrelativo: "JC/COOPAC DILE",
    correlativoInicial: 1,
    remitenteNombre: "Yojan Quispe Taco",
    remitenteCargo: "Jefe Comercial",
    asuntoPlantilla: "Llamada de atención por bajo avance en el cumplimiento de metas comerciales",
    observacionAdicional: "",
    reglasAsesor: {
      operaciones: { habilitado: true, modo: "CANTIDAD", comparador: "MENOR_QUE", umbral: 25 },
      crecimiento: { habilitado: true, modo: "MONTO", comparador: "MENOR_QUE", umbral: 25000 },
      moraPiso0: { habilitado: true, modo: "PORCENTAJE", comparador: "MAYOR_QUE", umbral: 10 },
      moraDeficiente: { habilitado: true, modo: "PORCENTAJE", comparador: "MAYOR_QUE", umbral: 2.5 },
      productividad: { habilitado: false, modo: "MONTO", comparador: "MENOR_QUE", umbral: 100000 },
      cartera: { habilitado: false, modo: "MONTO", comparador: "MENOR_QUE", umbral: 200000 },
      fstpd: { habilitado: false, modo: "PORCENTAJE", comparador: "MAYOR_QUE", umbral: 0.5 },
    },
    reglasAdmin: {
      operaciones: { habilitado: true, modo: "CANTIDAD", comparador: "MENOR_QUE", umbral: 80 },
      crecimiento: { habilitado: true, modo: "MONTO", comparador: "MENOR_QUE", umbral: 50000 },
      moraPiso0: { habilitado: true, modo: "PORCENTAJE", comparador: "MAYOR_QUE", umbral: 10 },
      moraDeficiente: { habilitado: true, modo: "PORCENTAJE", comparador: "MAYOR_QUE", umbral: 2.5 },
      productividad: { habilitado: false, modo: "MONTO", comparador: "MENOR_QUE", umbral: 150000 },
      cartera: { habilitado: false, modo: "MONTO", comparador: "MENOR_QUE", umbral: 1000000 },
      fstpd: { habilitado: false, modo: "PORCENTAJE", comparador: "MAYOR_QUE", umbral: 0.5 },
    },
  };
}

async function ensureSchemaMemorandums(): Promise<void> {
  if (schemaMemoEnsured) return;
  await pool.request().query(`
    IF OBJECT_ID(N'[DWH_Gestion_Cartera].[dbo].[cfg_memorandums_periodo]', N'U') IS NULL
    BEGIN
      CREATE TABLE [DWH_Gestion_Cartera].[dbo].[cfg_memorandums_periodo] (
        [Periodo]             VARCHAR(6) NOT NULL PRIMARY KEY,
        [Config_Json]         NVARCHAR(MAX) NOT NULL,
        [Actualizado_Por]     VARCHAR(150) NULL,
        [Fecha_Actualizacion] DATETIME NOT NULL DEFAULT GETDATE()
      );
    END
  `);
  schemaMemoEnsured = true;
}

function fmtSoles(v: number): string {
  return `S/ ${Number(v || 0).toLocaleString("es-PE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function evaluarRegla(
  regla: ReglaIndicadorMemo | undefined,
  opts: {
    monto: number;
    pct: number;
    cant: number;
    metaMontoMensual: number;
    metaCantMensual: number;
    sinAvance?: boolean;
    soloLimiteMora?: boolean;
  }
) {
  if (!regla || !regla.habilitado) {
    return { incumple: false, metaTexto: "", resultadoTexto: "", avanceTexto: "-" };
  }

  const umbral = Number(regla.umbral ?? 0);
  const modo = regla.modo || "MONTO";
  const comparador = regla.comparador || "MENOR_QUE";

  let resultadoNum = 0;
  let resultadoTexto = "";
  let metaNum = 0;
  let metaTexto = regla.etiquetaMeta || "";

  if (modo === "MONTO") {
    resultadoNum = Number(opts.monto || 0);
    resultadoTexto = fmtSoles(resultadoNum);
    metaNum =
      opts.metaMontoMensual > 0
        ? Number(opts.metaMontoMensual)
        : comparador === "MENOR_QUE"
        ? umbral
        : 0;
    if (!metaTexto) {
      metaTexto = opts.soloLimiteMora
        ? `Máx. ${umbral.toFixed(2)}%`
        : metaNum > 0
        ? fmtSoles(metaNum)
        : `Máx. ${fmtSoles(umbral)}`;
    }
  } else if (modo === "PORCENTAJE") {
    resultadoNum = Number(opts.pct || 0);
    resultadoTexto = `${resultadoNum.toFixed(2)}%`;
    metaNum = opts.metaMontoMensual > 0 ? Number(opts.metaMontoMensual) : umbral;
    if (!metaTexto) {
      metaTexto =
        comparador === "MAYOR_QUE"
          ? `Máximo ${umbral.toFixed(2)}%`
          : opts.metaMontoMensual > 0
          ? fmtSoles(opts.metaMontoMensual)
          : `${umbral.toFixed(2)}%`;
    }
  } else {
    resultadoNum = Number(opts.cant || 0);
    resultadoTexto = `${Math.round(resultadoNum).toLocaleString("es-PE")}`;
    metaNum =
      opts.metaCantMensual > 0
        ? Number(opts.metaCantMensual)
        : comparador === "MENOR_QUE"
        ? umbral
        : 0;
    if (!metaTexto) {
      metaTexto =
        metaNum > 0
          ? `${Math.round(metaNum).toLocaleString("es-PE")}`
          : `Máx. ${Math.round(umbral).toLocaleString("es-PE")}`;
    }
  }

  const valorParaUmbral =
    modo === "MONTO" ? resultadoNum : modo === "PORCENTAJE" ? resultadoNum : resultadoNum;
  const incumple =
    comparador === "MENOR_QUE" ? valorParaUmbral < umbral : valorParaUmbral > umbral;

  let avanceTexto = "-";
  if (!opts.sinAvance && metaNum > 0) {
    avanceTexto = `${((resultadoNum / metaNum) * 100).toFixed(2)}%`;
  }

  return { incumple, metaTexto, resultadoTexto, avanceTexto };
}

async function construirCandidatosMemo(periodo: string, cfg: ConfigMemorandums) {
  const [asesoresRes, adminsRes] = await Promise.all([
    pool.request().input("Periodo", sql.VarChar(6), periodo).query(`
      SET NOCOUNT ON;
      SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

      ;WITH AsesoresBase AS (
        SELECT
          UPPER(LTRIM(RTRIM(A.IdSAsesor))) AS IdSAsesor,
          MAX(COALESCE(NULLIF(LTRIM(RTRIM(A.AsesorNombresApellidos)), ''), NULLIF(LTRIM(RTRIM(A.Asesor)), ''), LTRIM(RTRIM(A.IdSAsesor)))) AS Nombre,
          MAX(RIGHT('00' + LTRIM(RTRIM(ISNULL(A.IdSAgencia, '01'))), 2)) AS IdAgencia,
          MAX(UPPER(LTRIM(RTRIM(ISNULL(A.Cargo, 'ANALISTA DE CREDITOS'))))) AS Cargo,
          ISNULL(MAX(A.ColocacionNumMeta), 25) AS MetaOperaciones
        FROM [DWH_Gestion_Cartera].[dbo].[dim_asesor] A WITH (NOLOCK)
        WHERE A.Periodo = @Periodo
          AND ISNULL(A.IdSAsesor, '') <> ''
          AND UPPER(LTRIM(RTRIM(A.IdSAsesor))) NOT IN (
            'PRECASTIGO','RJULI6','RJULIACA','RLIMA7','RQUILLA3','RSICUA4',
            'LHR5','HTEJ5','TKPN5','GHVJ5','OTA5','SDHF5','CMN5','HQND5','RTRES',
            'RUNO','RDOS'
          )
        GROUP BY UPPER(LTRIM(RTRIM(A.IdSAsesor)))
      ),
      MetasAgRef AS (
        SELECT
          RIGHT('00' + LTRIM(RTRIM(CAST(IdSAgencia AS VARCHAR(5)))), 2) AS IdAgencia,
          SUM(CASE WHEN ISNULL(CrecimientoMetaAjus, 0) > 0 THEN CrecimientoMetaAjus ELSE ISNULL(CrecimientoMeta, 0) END) AS MetaCrecAgencia
        FROM [dm_productividad].[dbo].[FctMensual] WITH (NOLOCK)
        WHERE RTRIM(LTRIM(Periodo)) = @Periodo
        GROUP BY RIGHT('00' + LTRIM(RTRIM(CAST(IdSAgencia AS VARCHAR(5)))), 2)
      ),
      FlowMes AS (
        SELECT
          UPPER(LTRIM(RTRIM(IdSAsesor))) AS IdSAsesor,
          SUM(ISNULL(ColocacionNumReal, 0)) AS Operaciones,
          SUM(ISNULL(ColocacionMontoReal, 0)) AS Desembolsado,
          SUM(ISNULL(RepagoReal, 0)) AS Repagos
        FROM [DWH_Gestion_Cartera].[dbo].[fct_flow] WITH (NOLOCK)
        WHERE RTRIM(LTRIM(Periodo)) = @Periodo
        GROUP BY UPPER(LTRIM(RTRIM(IdSAsesor)))
      ),
      StockAct AS (
        SELECT
          UPPER(LTRIM(RTRIM(IdSAsesor))) AS IdSAsesor,
          SUM(ISNULL(Cartera, 0)) AS Cartera,
          SUM(ISNULL(Mora9, 0)) AS Mora9,
          SUM(ISNULL(Mora31, 0)) AS Mora31,
          SUM(ISNULL(Mora150, 0)) AS Mora150,
          SUM(ISNULL(CarteraActualAnio, 0)) AS CarteraActualAnio,
          SUM(ISNULL(SaldoFSTPD, 0)) AS SaldoFSTPD,
          SUM(ISNULL(CreditosFSTPD, 0)) AS CreditosFSTPD
        FROM [DWH_Gestion_Cartera].[dbo].[vw_fct_stock_completo]
        WHERE Periodo = @Periodo
        GROUP BY UPPER(LTRIM(RTRIM(IdSAsesor)))
      )
      SELECT
        AB.IdSAsesor AS Id,
        AB.Nombre,
        AB.IdAgencia,
        AB.Cargo,
        ISNULL(AB.MetaOperaciones, 25) AS MetaOperaciones,
        ISNULL(MR.MetaCrecAgencia, 0) AS MetaCrecimiento,
        ISNULL(FM.Operaciones, 0) AS Operaciones,
        ISNULL(FM.Desembolsado, 0) AS Desembolsado,
        (ISNULL(FM.Desembolsado, 0) - ISNULL(FM.Repagos, 0)) AS CrecimientoBruto,
        ((ISNULL(FM.Desembolsado, 0) - ISNULL(FM.Repagos, 0)) - CASE WHEN @Periodo >= '202612' THEN CASE WHEN AB.IdAgencia IN ('10', '11', '12', '13') THEN 0 ELSE ISNULL(SA.Mora31, 0) END ELSE ISNULL(SA.Mora150, 0) END) AS CrecimientoNeto,
        ISNULL(SA.Cartera, 0) AS Cartera,
        ISNULL(SA.Mora9, 0) AS MoraPisoMonto,
        ISNULL(SA.Mora31, 0) AS MoraDefMonto,
        ISNULL(SA.SaldoFSTPD, 0) AS FstpdMonto,
        ISNULL(SA.CreditosFSTPD, 0) AS FstpdCant,
        CASE WHEN ISNULL(SA.Cartera, 0) > 0
          THEN ROUND((ISNULL(SA.Mora9, 0) / SA.Cartera) * 100.0, 2) ELSE 0 END AS MoraPisoPct,
        CASE WHEN ISNULL(SA.Cartera, 0) > 0
          THEN ROUND((ISNULL(SA.Mora31, 0) / SA.Cartera) * 100.0, 2) ELSE 0 END AS MoraDefPct,
        CASE WHEN ISNULL(SA.CarteraActualAnio, 0) > 0
          THEN ROUND((ISNULL(SA.SaldoFSTPD, 0) / SA.CarteraActualAnio) * 100.0, 2) ELSE 0 END AS FstpdPct
      FROM AsesoresBase AB
      LEFT JOIN MetasAgRef MR ON MR.IdAgencia = AB.IdAgencia
      LEFT JOIN FlowMes FM ON FM.IdSAsesor = AB.IdSAsesor
      LEFT JOIN StockAct SA ON SA.IdSAsesor = AB.IdSAsesor
      ORDER BY AB.IdAgencia, AB.Nombre;
    `),
    pool.request().input("Periodo", sql.VarChar(6), periodo).query(`
      SET NOCOUNT ON;
      SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

      WITH Agencias AS (
        SELECT * FROM (VALUES
          ('01', 'Wanchaq'), ('02', 'San Jerónimo'), ('03', 'Quillabamba'),
          ('04', 'Sicuani'), ('05', 'Molino'), ('06', 'Juliaca'),
          ('07', 'Lima Los Olivos'), ('08', 'Tica Tica'), ('09', 'Magisterio'),
          ('10', 'Lima SJL'), ('11', 'Chiclayo'), ('12', 'Arequipa'),
          ('13', 'Pucallpa')
        ) AS t(IdSAgencia, NombreAgencia)
      ),
      AdminPeriodo AS (
        SELECT
          RIGHT('00' + LTRIM(RTRIM(ISNULL(IdSAgencia, '01'))), 2) AS IdSAgencia,
          MAX(LTRIM(RTRIM(ISNULL(Nombre, '')))) AS NombreAdmin,
          MAX(LTRIM(RTRIM(ISNULL(CorreoCorporativo, '')))) AS CorreoCorporativo
        FROM [DWH_Gestion_Cartera].[dbo].[dim_administrador] WITH (NOLOCK)
        WHERE RTRIM(LTRIM(Periodo)) = @Periodo
        GROUP BY RIGHT('00' + LTRIM(RTRIM(ISNULL(IdSAgencia, '01'))), 2)
      ),
      MetasAg AS (
        SELECT
          RIGHT('00' + LTRIM(RTRIM(CAST(IdSAgencia AS VARCHAR(5)))), 2) AS IdSAgencia,
          SUM(CASE WHEN ISNULL(ColocacionNumMetaAjus, 0) > 0 THEN ColocacionNumMetaAjus ELSE ISNULL(ColocacionNumMeta, 0) END) AS MetaOp,
          SUM(CASE WHEN ISNULL(CrecimientoMetaAjus, 0) > 0 THEN CrecimientoMetaAjus ELSE ISNULL(CrecimientoMeta, 0) END) AS MetaCrec
        FROM [dm_productividad].[dbo].[FctMensual] WITH (NOLOCK)
        WHERE RTRIM(LTRIM(Periodo)) = @Periodo
        GROUP BY RIGHT('00' + LTRIM(RTRIM(CAST(IdSAgencia AS VARCHAR(5)))), 2)
      ),
      AsesoresAg AS (
        SELECT
          RIGHT('00' + LTRIM(RTRIM(ISNULL(A.IdSAgencia, '01'))), 2) AS IdSAgencia,
          COUNT(DISTINCT UPPER(LTRIM(RTRIM(A.IdSAsesor)))) AS NAsesores
        FROM [DWH_Gestion_Cartera].[dbo].[dim_asesor] A WITH (NOLOCK)
        WHERE A.Periodo = @Periodo
          AND UPPER(ISNULL(A.Cargo, '')) NOT LIKE '%RECUPER%'
        GROUP BY RIGHT('00' + LTRIM(RTRIM(ISNULL(A.IdSAgencia, '01'))), 2)
      ),
      FlowAg AS (
        SELECT
          RIGHT('00' + LTRIM(RTRIM(IdSAgencia)), 2) AS IdSAgencia,
          SUM(ISNULL(ColocacionNumReal, 0)) AS Operaciones,
          SUM(ISNULL(ColocacionMontoReal, 0)) AS Desembolsado,
          SUM(ISNULL(RepagoReal, 0)) AS Repagos
        FROM [DWH_Gestion_Cartera].[dbo].[fct_flow] WITH (NOLOCK)
        WHERE RTRIM(LTRIM(Periodo)) = @Periodo
        GROUP BY RIGHT('00' + LTRIM(RTRIM(IdSAgencia)), 2)
      ),
      StockAg AS (
        SELECT
          RIGHT('00' + LTRIM(RTRIM(IdSAgencia)), 2) AS IdSAgencia,
          SUM(ISNULL(Cartera, 0)) AS Cartera,
          SUM(ISNULL(Mora9, 0)) AS MoraPisoMonto,
          SUM(ISNULL(Mora31, 0)) AS MoraDefMonto,
          SUM(ISNULL(Mora150, 0)) AS Mora150,
          SUM(ISNULL(CarteraActualAnio, 0)) AS CarteraActualAnio,
          SUM(ISNULL(SaldoFSTPD, 0)) AS FstpdMonto,
          SUM(ISNULL(CreditosFSTPD, 0)) AS FstpdCant
        FROM [DWH_Gestion_Cartera].[dbo].[vw_fct_stock_completo]
        WHERE Periodo = @Periodo
        GROUP BY RIGHT('00' + LTRIM(RTRIM(IdSAgencia)), 2)
      )
      SELECT
        'ADMIN_' + A.IdSAgencia AS Id,
        COALESCE(NULLIF(AP.NombreAdmin, ''), 'ADMINISTRADOR ' + UPPER(A.NombreAgencia)) AS Nombre,
        ISNULL(AP.CorreoCorporativo, '') AS CorreoCorporativo,
        A.IdSAgencia AS IdAgencia,
        'Administrador de Agencia ' + A.NombreAgencia AS Cargo,
        ISNULL(AA.NAsesores, 1) AS NAsesores,
        ISNULL(MA.MetaOp, 0) AS MetaOperaciones,
        ISNULL(MA.MetaCrec, 0) AS MetaCrecimiento,
        ISNULL(FA.Operaciones, 0) AS Operaciones,
        ISNULL(FA.Desembolsado, 0) AS Desembolsado,
        (ISNULL(FA.Desembolsado, 0) - ISNULL(FA.Repagos, 0)) AS CrecimientoBruto,
        ((ISNULL(FA.Desembolsado, 0) - ISNULL(FA.Repagos, 0)) - CASE WHEN @Periodo >= '202612' THEN CASE WHEN A.IdSAgencia IN ('10', '11', '12', '13') THEN 0 ELSE ISNULL(SA.MoraDefMonto, 0) END ELSE ISNULL(SA.Mora150, 0) END) AS CrecimientoNeto,
        ISNULL(SA.Cartera, 0) AS Cartera,
        ISNULL(SA.MoraPisoMonto, 0) AS MoraPisoMonto,
        ISNULL(SA.MoraDefMonto, 0) AS MoraDefMonto,
        ISNULL(SA.FstpdMonto, 0) AS FstpdMonto,
        ISNULL(SA.FstpdCant, 0) AS FstpdCant,
        CASE WHEN ISNULL(SA.Cartera, 0) > 0
          THEN ROUND((ISNULL(SA.MoraPisoMonto, 0) / SA.Cartera) * 100.0, 2) ELSE 0 END AS MoraPisoPct,
        CASE WHEN ISNULL(SA.Cartera, 0) > 0
          THEN ROUND((ISNULL(SA.MoraDefMonto, 0) / SA.Cartera) * 100.0, 2) ELSE 0 END AS MoraDefPct,
        CASE WHEN ISNULL(SA.CarteraActualAnio, 0) > 0
          THEN ROUND((ISNULL(SA.FstpdMonto, 0) / SA.CarteraActualAnio) * 100.0, 2) ELSE 0 END AS FstpdPct
      FROM Agencias A
      LEFT JOIN AdminPeriodo AP ON AP.IdSAgencia = A.IdSAgencia
      LEFT JOIN MetasAg MA ON MA.IdSAgencia = A.IdSAgencia
      LEFT JOIN AsesoresAg AA ON AA.IdSAgencia = A.IdSAgencia
      LEFT JOIN FlowAg FA ON FA.IdSAgencia = A.IdSAgencia
      LEFT JOIN StockAg SA ON SA.IdSAgencia = A.IdSAgencia
      ORDER BY A.IdSAgencia;
    `),
  ]);

  const mapearPersona = (r: any, tipo: "ASESOR" | "ADMIN", idxCorrelativo: number) => {
    const cod = String(r.IdAgencia || "01").padStart(2, "0");
    const nomAg = AGENCY_NAMES[cod] || `Agencia ${cod}`;
    const reglas = tipo === "ADMIN" ? cfg.reglasAdmin : cfg.reglasAsesor;

    const ops = Number(r.Operaciones || 0);
    const metaOp = Number(r.MetaOperaciones || 0);
    const crecNeto = Number(r.CrecimientoNeto || 0);
    const metaCrec = Number(r.MetaCrecimiento || 0);
    const cartera = Number(r.Cartera || 0);
    const desembolsado = Number(r.Desembolsado || 0);
    const nAsesores = Math.max(1, Number(r.NAsesores || 1));
    const productividadMonto = tipo === "ADMIN" ? desembolsado / nAsesores : desembolsado;

    const rOp = evaluarRegla(reglas.operaciones, {
      monto: desembolsado,
      pct: metaOp > 0 ? (ops / metaOp) * 100 : 0,
      cant: ops,
      metaMontoMensual: metaCrec,
      metaCantMensual: metaOp,
    });
    const rCrec = evaluarRegla(reglas.crecimiento, {
      monto: crecNeto,
      pct: metaCrec > 0 ? (crecNeto / metaCrec) * 100 : 0,
      cant: ops,
      metaMontoMensual: metaCrec,
      metaCantMensual: metaOp,
    });
    const rMoraPiso = evaluarRegla(reglas.moraPiso0, {
      monto: Number(r.MoraPisoMonto || 0),
      pct: Number(r.MoraPisoPct || 0),
      cant: 0,
      metaMontoMensual: 0,
      metaCantMensual: 0,
      sinAvance: true,
      soloLimiteMora: true,
    });
    const rMoraDef = evaluarRegla(reglas.moraDeficiente, {
      monto: Number(r.MoraDefMonto || 0),
      pct: Number(r.MoraDefPct || 0),
      cant: 0,
      metaMontoMensual: 0,
      metaCantMensual: 0,
      sinAvance: true,
      soloLimiteMora: true,
    });
    const rProd = evaluarRegla(reglas.productividad, {
      monto: productividadMonto,
      pct: cartera > 0 ? (desembolsado / cartera) * 100 : 0,
      cant: ops,
      metaMontoMensual: metaCrec,
      metaCantMensual: metaOp,
    });
    const rCart = evaluarRegla(reglas.cartera, {
      monto: cartera,
      pct: metaCrec > 0 ? (cartera / metaCrec) * 100 : 0,
      cant: 0,
      metaMontoMensual: metaCrec,
      metaCantMensual: metaOp,
    });
    const rFstpd = evaluarRegla(reglas.fstpd, {
      monto: Number(r.FstpdMonto || 0),
      pct: Number(r.FstpdPct || 0),
      cant: Number(r.FstpdCant || 0),
      metaMontoMensual: Number(r.CarteraActualAnio || 0),
      metaCantMensual: metaOp,
    });

    const filasIndicadores: Array<{
      indicador: string;
      meta: string;
      resultado: string;
      avance: string;
      incumple: boolean;
    }> = [];

    if (reglas.operaciones?.habilitado) {
      filasIndicadores.push({
        indicador: "Operaciones",
        meta: rOp.metaTexto,
        resultado: rOp.resultadoTexto,
        avance: rOp.avanceTexto,
        incumple: rOp.incumple,
      });
    }
    if (reglas.crecimiento?.habilitado) {
      filasIndicadores.push({
        indicador: "Crecimiento neto de cartera",
        meta: rCrec.metaTexto,
        resultado: rCrec.resultadoTexto,
        avance: rCrec.avanceTexto,
        incumple: rCrec.incumple,
      });
    }
    if (reglas.moraPiso0?.habilitado) {
      filasIndicadores.push({
        indicador: "Mora Piso 0",
        meta: rMoraPiso.metaTexto,
        resultado: rMoraPiso.resultadoTexto,
        avance: "-",
        incumple: rMoraPiso.incumple,
      });
    }
    if (reglas.moraDeficiente?.habilitado) {
      filasIndicadores.push({
        indicador: "Mora Deficiente",
        meta: rMoraDef.metaTexto,
        resultado: rMoraDef.resultadoTexto,
        avance: "-",
        incumple: rMoraDef.incumple,
      });
    }
    if (reglas.productividad?.habilitado) {
      filasIndicadores.push({
        indicador: "Productividad",
        meta: rProd.metaTexto,
        resultado: rProd.resultadoTexto,
        avance: rProd.avanceTexto,
        incumple: rProd.incumple,
      });
    }
    if (reglas.cartera?.habilitado) {
      filasIndicadores.push({
        indicador: "Cartera",
        meta: rCart.metaTexto,
        resultado: rCart.resultadoTexto,
        avance: rCart.avanceTexto,
        incumple: rCart.incumple,
      });
    }
    if (reglas.fstpd?.habilitado) {
      filasIndicadores.push({
        indicador: "FSTPD",
        meta: rFstpd.metaTexto,
        resultado: rFstpd.resultadoTexto,
        avance: rFstpd.avanceTexto,
        incumple: rFstpd.incumple,
      });
    }

    const incumplimientos = filasIndicadores.filter((f) => f.incumple).map((f) => f.indicador);
    const nroFormateado = String(idxCorrelativo).padStart(3, "0");
    const anio = periodo.slice(0, 4);

    return {
      id: `${tipo}_${r.Id}`,
      codigoCorrelativo: `${nroFormateado}-${anio}-${cfg.prefijoCorrelativo}`,
      tipo,
      idAgencia: cod,
      agencia: `${cod} - ${nomAg}`,
      nombre: r.Nombre,
      correoCorporativo: String(r.CorreoCorporativo || "").trim(),
      cargo:
        tipo === "ADMIN"
          ? `Administrador de Agencia ${nomAg}`
          : `${r.Cargo} · Agencia ${nomAg}`,
      incumplimientos,
      tieneIncumplimientos: incumplimientos.length > 0,
      filasIndicadores,
    };
  };

  const rawAsesores = asesoresRes.recordset || [];
  const rawAdmins = adminsRes.recordset || [];

  const corrBase = Math.max(1, Number(cfg.correlativoInicial || 1));
  const candidatos: any[] = [];
  let seq = corrBase;

  for (const a of rawAdmins) {
    candidatos.push(mapearPersona(a, "ADMIN", seq++));
  }
  for (const s of rawAsesores) {
    candidatos.push(mapearPersona(s, "ASESOR", seq++));
  }

  const correosMongo = await buscarCorreosEnMongoUsers(candidatos);
  for (const c of candidatos) {
    const mailEncontrado = correosMongo.get(c.id);
    if (mailEncontrado) {
      c.correoCorporativo = mailEncontrado;
    }
  }

  return candidatos;
}

router.get(
  ["/:periodo", "/memorandums/:periodo", "/api/memorandums/:periodo"],
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      if (!/^\d{6}$/.test(periodo)) {
        return res.status(400).json({ ok: false, message: "Periodo inválido (use YYYYMM)." });
      }

      await ensureSchemaMemorandums();

      const cfgRes = await pool
        .request()
        .input("Periodo", sql.VarChar(6), periodo)
        .query(`
          SELECT TOP 1 *
          FROM [DWH_Gestion_Cartera].[dbo].[cfg_memorandums_periodo] WITH (NOLOCK)
          WHERE Periodo = @Periodo;
        `);

      const defaults = buildDefaultConfigMemorandums();
      let config: ConfigMemorandums = defaults;
      if (cfgRes.recordset?.[0]?.Config_Json) {
        try {
          const parsed = JSON.parse(cfgRes.recordset[0].Config_Json);
          config = {
            ...defaults,
            ...parsed,
            reglasAsesor: { ...defaults.reglasAsesor, ...(parsed.reglasAsesor || {}) },
            reglasAdmin: { ...defaults.reglasAdmin, ...(parsed.reglasAdmin || {}) },
          };
        } catch {
          config = defaults;
        }
      }

      const remitenteResuelto = await resolverCorreoRemitenteMongo({
        email: req.authUser?.email || (req.query.remitenteEmail as string),
        dni: req.authUser?.dni || (req.query.dni as string),
        userCode: req.authUser?.idUser || (req.query.userCode as string),
        razon: req.authUser?.razon || (req.query.razon as string),
      });

      const items = await construirCandidatosMemo(periodo, config);
      return res.json({
        ok: true,
        periodo,
        config,
        remitenteEmailDetectado: remitenteResuelto,
        items,
      });
    } catch (err: any) {
      console.error("Error GET /api/memorandums/:periodo:", err);
      return res.status(500).json({ ok: false, message: err.message });
    }
  }
);

router.post(
  ["/:periodo/guardar", "/memorandums/:periodo/guardar", "/api/memorandums/:periodo/guardar"],
  requireAuth,
  requireScope("GLOBAL"),
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      const { config, usuario: usuarioBody = "Gerencia" } = req.body || {};
      const usuario = req.authUser?.razon || req.authUser?.email || usuarioBody;

      await ensureSchemaMemorandums();
      const configStr = JSON.stringify(config || buildDefaultConfigMemorandums());

      await pool
        .request()
        .input("Periodo", sql.VarChar(6), periodo)
        .input("ConfigJson", sql.NVarChar(sql.MAX), configStr)
        .input("Usuario", sql.VarChar(150), usuario)
        .query(`
          MERGE [DWH_Gestion_Cartera].[dbo].[cfg_memorandums_periodo] AS T
          USING (SELECT @Periodo AS Periodo) AS S
          ON T.Periodo = S.Periodo
          WHEN MATCHED THEN
            UPDATE SET
              Config_Json = @ConfigJson,
              Actualizado_Por = @Usuario,
              Fecha_Actualizacion = GETDATE()
          WHEN NOT MATCHED THEN
            INSERT (Periodo, Config_Json, Actualizado_Por)
            VALUES (@Periodo, @ConfigJson, @Usuario);
        `);

      return res.json({ ok: true, periodo });
    } catch (err: any) {
      console.error("Error POST /api/memorandums/:periodo/guardar:", err);
      return res.status(500).json({ ok: false, message: err.message });
    }
  }
);

// Iniciar sesión SMTP con duración de 30 minutos en memoria (se libera automáticamente)
router.post(
  [
    "/:periodo/sesion-correo",
    "/memorandums/:periodo/sesion-correo",
    "/api/memorandums/:periodo/sesion-correo",
  ],
  async (req: Request, res: Response) => {
    try {
      const { remitenteEmail, remitentePassword, smtpHost, smtpPort, smtpSecure } =
        req.body || {};

      const emailFrom = String(remitenteEmail || "").trim().toLowerCase();
      const passFrom = String(remitentePassword || "");

      if (!emailFrom || !passFrom) {
        return res.status(400).json({
          ok: false,
          message: "Ingresa tu correo corporativo y contraseña.",
        });
      }

      const hostFinal = String(
        smtpHost || process.env.SMTP_HOST || "dragon.vivawebhost.com"
      ).trim();
      const portFinal = Number(smtpPort || process.env.SMTP_PORT || 465);
      const secureFinal =
        typeof smtpSecure === "boolean"
          ? smtpSecure
          : process.env.SMTP_SECURE
          ? String(process.env.SMTP_SECURE).toLowerCase() === "true"
          : portFinal === 465;

      const transporter = nodemailer.createTransport({
        host: hostFinal,
        port: portFinal,
        secure: secureFinal,
        auth: { user: emailFrom, pass: passFrom },
        tls: { rejectUnauthorized: false },
      });

      await transporter.verify();

      const sessionId = crypto.randomBytes(24).toString("hex");
      const ahora = Date.now();
      const expiresAt = ahora + MAIL_SESSION_TTL_MS;

      mailSessions.set(sessionId, {
        sessionId,
        email: emailFrom,
        password: passFrom,
        smtpHost: hostFinal,
        smtpPort: portFinal,
        smtpSecure: secureFinal,
        createdAt: ahora,
        expiresAt,
      });

      return res.json({
        ok: true,
        sessionId,
        email: emailFrom,
        expiresAt,
        ttlMinutes: 30,
      });
    } catch (err: any) {
      console.error("Error POST /api/memorandums/:periodo/sesion-correo:", err);
      return res.status(401).json({
        ok: false,
        message: err?.message || "Credenciales SMTP inválidas o servidor no accesible.",
      });
    }
  }
);

router.post(
  [
    "/:periodo/cerrar-sesion-correo",
    "/memorandums/:periodo/cerrar-sesion-correo",
    "/api/memorandums/:periodo/cerrar-sesion-correo",
  ],
  async (req: Request, res: Response) => {
    const sid = String(req.body?.sessionId || "").trim();
    if (sid) mailSessions.delete(sid);
    return res.json({ ok: true });
  }
);

const LOGO_DILE_URL = "https://plataformadepagosdile.netlify.app/dile.png";
let cachedLogoPngBytes: Uint8Array | null = null;

async function obtenerLogoDileBytes(): Promise<Uint8Array | null> {
  if (cachedLogoPngBytes) return cachedLogoPngBytes;
  try {
    const resp = await fetch(LOGO_DILE_URL);
    if (!resp.ok) return null;
    const arrBuf = await resp.arrayBuffer();
    cachedLogoPngBytes = new Uint8Array(arrBuf);
    return cachedLogoPngBytes;
  } catch {
    return null;
  }
}

function safePdfText(val: unknown): string {
  return String(val || "")
    .replace(/≥/g, ">=")
    .replace(/≤/g, "<=")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/•/g, "-")
    .replace(/[^\x20-\x7E\xA0-\xFF\u2013\u2014]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wrapPdfLines(
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number
): string[] {
  const clean = safePdfText(text);
  if (!clean) return [];
  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";

  for (const w of words) {
    const test = current ? `${current} ${w}` : w;
    if (font.widthOfTextAtSize(test, size) <= maxWidth) {
      current = test;
    } else {
      if (current) lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function hexRgb(r: number, g: number, b: number) {
  return rgb(r / 255, g / 255, b / 255);
}

async function generarMemorandumPdfBuffer(params: {
  codigoCorrelativo: string;
  nombre: string;
  cargo: string;
  remitenteNombre: string;
  remitenteCargo: string;
  asuntoCompleto: string;
  periodoTexto: string;
  fechaHoyTexto: string;
  observacionAdicional?: string;
  firmaDataUrl?: string;
  filasIndicadores: Array<{
    indicador: string;
    meta: string;
    resultado: string;
    avance: string;
    incumple?: boolean;
  }>;
}): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]); // A4 vertical
  const { width, height } = page.getSize();

  const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const marginX = 36;
  const usableW = width - marginX * 2;
  const colorInk = hexRgb(15, 23, 42);
  const colorMuted = hexRgb(100, 116, 139);
  const colorBorder = hexRgb(148, 163, 184);
  const colorLightBorder = hexRgb(203, 213, 225);

  // 1. Cabecera con logo y franja amarilla
  const logoBytes = await obtenerLogoDileBytes();
  if (logoBytes) {
    try {
      const logoImg = await pdfDoc.embedPng(logoBytes);
      const scale = 30 / logoImg.height;
      page.drawImage(logoImg, {
        x: marginX,
        y: height - 58,
        width: logoImg.width * scale,
        height: 30,
      });
    } catch {
      // Continuar sin logo si falla el formato
    }
  }

  const headerSub = safePdfText("COOPERATIVA DE AHORRO Y CRÉDITO DILE");
  const headerSubW = fontBold.widthOfTextAtSize(headerSub, 8);
  page.drawText(headerSub, {
    x: width - marginX - headerSubW,
    y: height - 46,
    size: 8,
    font: fontBold,
    color: colorMuted,
  });

  page.drawRectangle({
    x: marginX,
    y: height - 66,
    width: usableW,
    height: 2.5,
    color: hexRgb(250, 204, 21),
  });

  // 2. Título centrado
  let y = height - 88;
  const tit1 = safePdfText("COOPERATIVA DE AHORRO Y CRÉDITO DILE");
  const tit2 = safePdfText(`MEMORÁNDUM NRO. ${params.codigoCorrelativo}`);
  page.drawText(tit1, {
    x: (width - fontBold.widthOfTextAtSize(tit1, 10.5)) / 2,
    y,
    size: 10.5,
    font: fontBold,
    color: colorInk,
  });
  y -= 14;
  page.drawText(tit2, {
    x: (width - fontBold.widthOfTextAtSize(tit2, 10.5)) / 2,
    y,
    size: 10.5,
    font: fontBold,
    color: colorInk,
  });

  // 3. Bloque PARA / DE / ASUNTO / FECHA
  y -= 22;
  const metaRows = [
    { label: "PARA", value: `: Sr(a). ${params.nombre} · ${params.cargo}`, boldVal: false },
    { label: "DE", value: `: ${params.remitenteNombre} · ${params.remitenteCargo}`, boldVal: false },
    { label: "ASUNTO", value: `: ${params.asuntoCompleto}`, boldVal: true },
    { label: "FECHA", value: `: ${params.fechaHoyTexto}`, boldVal: false },
  ];

  for (const row of metaRows) {
    page.drawText(row.label, {
      x: marginX,
      y,
      size: 9.5,
      font: fontBold,
      color: colorInk,
    });
    const valFont = row.boldVal ? fontBold : fontReg;
    const valLines = wrapPdfLines(row.value, valFont, 9.5, usableW - 58);
    for (let i = 0; i < valLines.length; i++) {
      page.drawText(valLines[i], {
        x: marginX + 58,
        y: y - i * 12.5,
        size: 9.5,
        font: valFont,
        color: colorInk,
      });
    }
    y -= Math.max(1, valLines.length) * 12.5 + 3;
  }

  page.drawLine({
    start: { x: marginX, y: y + 2 },
    end: { x: width - marginX, y: y + 2 },
    thickness: 0.8,
    color: colorLightBorder,
  });

  // 4. Cuerpo del memorándum
  y -= 16;
  const drawParagraph = (text: string, bold = false, gapAfter = 8) => {
    const f = bold ? fontBold : fontReg;
    const lines = wrapPdfLines(text, f, 9.2, usableW);
    for (const line of lines) {
      page.drawText(line, { x: marginX, y, size: 9.2, font: f, color: colorInk });
      y -= 12.6;
    }
    y -= gapAfter;
  };

  drawParagraph("De mi consideración:", true, 6);
  drawParagraph(
    `Por medio del presente me dirijo a usted para expresarle la preocupación de esta Jefatura respecto al nivel de avance que viene registrando en el cumplimiento de los indicadores comerciales correspondientes al periodo ${params.periodoTexto}.`
  );
  drawParagraph(
    "De acuerdo con el reporte de seguimiento comercial del periodo, usted registra los siguientes resultados:",
    false,
    6
  );

  // 5. Tabla de indicadores
  const cols = [
    { title: "Indicador", w: 185, align: "left" as const },
    { title: "Meta", w: 125, align: "center" as const },
    { title: "Resultado", w: 125, align: "center" as const },
    { title: "% Avance", w: usableW - 435, align: "center" as const },
  ];

  const rowH = 19;
  const drawTableRow = (
    cells: string[],
    opts: { header?: boolean; fail?: boolean; boldColIdx?: number }
  ) => {
    const topY = y;
    const bottomY = topY - rowH;

    if (opts.header) {
      page.drawRectangle({
        x: marginX,
        y: bottomY,
        width: usableW,
        height: rowH,
        color: hexRgb(241, 245, 249),
      });
    } else if (opts.fail) {
      page.drawRectangle({
        x: marginX,
        y: bottomY,
        width: usableW,
        height: rowH,
        color: hexRgb(255, 245, 245),
      });
    }

    let curX = marginX;
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      page.drawRectangle({
        x: curX,
        y: bottomY,
        width: col.w,
        height: rowH,
        borderColor: colorBorder,
        borderWidth: 0.7,
      });

      const txt = safePdfText(cells[i] || "");
      const f = opts.header || opts.boldColIdx === i ? fontBold : fontReg;
      const fSize = 8.8;
      const txtW = f.widthOfTextAtSize(txt, fSize);
      const textX =
        col.align === "left" ? curX + 6 : curX + Math.max(4, (col.w - txtW) / 2);

      page.drawText(txt, {
        x: textX,
        y: bottomY + 6,
        size: fSize,
        font: f,
        color: colorInk,
      });
      curX += col.w;
    }
    y = bottomY;
  };

  drawTableRow(
    cols.map((c) => c.title),
    { header: true }
  );

  for (const fila of params.filasIndicadores || []) {
    drawTableRow(
      [fila.indicador, fila.meta, fila.resultado, fila.avance || "-"],
      { fail: Boolean(fila.incumple), boldColIdx: 2 }
    );
  }

  y -= 14;
  drawParagraph(
    "Estos resultados reflejan un avance inferior al esperado para la fecha y evidencian una brecha respecto de los parámetros establecidos por la Cooperativa, los cuales forman parte de la evaluación del desempeño."
  );
  drawParagraph(
    "En tal sentido, SE LE EXHORTA a redoblar sus esfuerzos y ejecutar un plan de trabajo que le permita revertir los resultados obtenidos, optimizando la gestión de su cartera, fortaleciendo el seguimiento de operaciones y coordinando con su jefatura inmediata para mejorar su productividad."
  );
  drawParagraph(
    "Se deja constancia de que el presente memorándum tiene carácter preventivo y correctivo. La persistencia de resultados por debajo de los objetivos institucionales sin causa debidamente justificada podrá dar lugar a las medidas administrativas y disciplinarias correspondientes según el Reglamento Interno de Trabajo y la normativa laboral vigente."
  );
  if (params.observacionAdicional) {
    drawParagraph(params.observacionAdicional);
  }

  // 6. Bloque inferior fijo: Firmas + Cargo de Recepción
  const blockBottomY = 92;
  const blockTopY = 205;

  // Columna izquierda: Remitente y firma
  page.drawText("Atentamente,", {
    x: marginX,
    y: blockTopY - 10,
    size: 9.2,
    font: fontReg,
    color: colorInk,
  });

  let firmaInsertada = false;
  if (params.firmaDataUrl) {
    const match = String(params.firmaDataUrl).match(/^data:image\/(png|jpe?g);base64,(.+)$/i);
    if (match) {
      try {
        const imgBytes = Buffer.from(match[2], "base64");
        const img =
          match[1].toLowerCase() === "png"
            ? await pdfDoc.embedPng(imgBytes)
            : await pdfDoc.embedJpg(imgBytes);
        const maxW = 190;
        const maxH = 56;
        const scale = Math.min(maxW / img.width, maxH / img.height);
        page.drawImage(img, {
          x: marginX,
          y: blockBottomY + 40,
          width: img.width * scale,
          height: img.height * scale,
        });
        firmaInsertada = true;
      } catch {
        firmaInsertada = false;
      }
    }
  }

  if (!firmaInsertada) {
    page.drawLine({
      start: { x: marginX, y: blockBottomY + 44 },
      end: { x: marginX + 160, y: blockBottomY + 44 },
      thickness: 0.8,
      color: colorMuted,
    });
    page.drawText("Espacio para firma", {
      x: marginX,
      y: blockBottomY + 48,
      size: 7.5,
      font: fontReg,
      color: colorMuted,
    });
  }

  page.drawText(safePdfText(params.remitenteNombre), {
    x: marginX,
    y: blockBottomY + 28,
    size: 9.2,
    font: fontBold,
    color: colorInk,
  });
  page.drawText(safePdfText(params.remitenteCargo), {
    x: marginX,
    y: blockBottomY + 16,
    size: 8.8,
    font: fontReg,
    color: colorInk,
  });
  page.drawText("COOPAC DILE", {
    x: marginX,
    y: blockBottomY + 4,
    size: 9,
    font: fontBold,
    color: colorInk,
  });

  // Columna derecha: Cargo de recepción
  const cardX = 285;
  const cardW = width - marginX - cardX;
  const cardH = blockTopY - blockBottomY;
  page.drawRectangle({
    x: cardX,
    y: blockBottomY,
    width: cardW,
    height: cardH,
    borderColor: colorLightBorder,
    borderWidth: 0.9,
  });

  page.drawText(safePdfText("Cargo de recepción"), {
    x: cardX + 10,
    y: blockTopY - 14,
    size: 9.2,
    font: fontBold,
    color: colorInk,
  });

  const recLines = wrapPdfLines(
    "He recibido el presente memorándum y tomo conocimiento de su contenido.",
    fontReg,
    8,
    cardW - 20
  );
  recLines.forEach((ln, idx) => {
    page.drawText(ln, {
      x: cardX + 10,
      y: blockTopY - 26 - idx * 10,
      size: 8,
      font: fontReg,
      color: hexRgb(51, 65, 85),
    });
  });

  page.drawLine({
    start: { x: cardX + 10, y: blockBottomY + 44 },
    end: { x: cardX + cardW - 10, y: blockBottomY + 44 },
    thickness: 0.8,
    color: hexRgb(71, 85, 105),
  });

  const nombreRecLines = wrapPdfLines(params.nombre, fontBold, 8.6, cardW - 20);
  page.drawText(nombreRecLines[0] || "", {
    x: cardX + 10,
    y: blockBottomY + 32,
    size: 8.6,
    font: fontBold,
    color: colorInk,
  });

  const cargoRecLines = wrapPdfLines(params.cargo, fontReg, 8, cardW - 20);
  page.drawText(cargoRecLines[0] || "", {
    x: cardX + 10,
    y: blockBottomY + 21,
    size: 8,
    font: fontReg,
    color: hexRgb(71, 85, 105),
  });

  const anio = params.periodoTexto.slice(-4) || new Date().getFullYear().toString();
  page.drawText(`Fecha: ______ / ______ / ${anio}`, {
    x: cardX + 10,
    y: blockBottomY + 8,
    size: 8.2,
    font: fontReg,
    color: colorInk,
  });

  // 7. Pie institucional azul con 6 oficinas
  const footerY = 26;
  const footerH = 52;
  page.drawRectangle({
    x: marginX,
    y: footerY,
    width: usableW,
    height: footerH,
    color: hexRgb(23, 37, 84),
  });

  const oficinas = [
    { t: "OFICINA PRINCIPAL", l1: "Av. Garcilaso N° 415", l2: "Wanchaq · 959 227 256" },
    { t: "SAN JERÓNIMO", l1: "Av. Licollapimpa A-4", l2: "084-623125" },
    { t: "OFICINA MOLINO", l1: "P.J. Manco Cápac 10 H-25", l2: "084-267127" },
    { t: "TICA TICA", l1: "APV Tica Tica Mz. F-1 Lt. 8", l2: "084-654716" },
    { t: "QUILLABAMBA", l1: "Jr. Martín Pío Concha 120", l2: "084-608370" },
    { t: "SICUANI", l1: "Jr. Tacna N° 106", l2: "974 348 406" },
  ];

  const colFooterW = usableW / oficinas.length;
  oficinas.forEach((of, idx) => {
    const fx = marginX + 6 + idx * colFooterW;
    page.drawText(safePdfText(of.t), {
      x: fx,
      y: footerY + 37,
      size: 6.2,
      font: fontBold,
      color: hexRgb(252, 211, 77),
    });
    page.drawText(safePdfText(of.l1), {
      x: fx,
      y: footerY + 24,
      size: 5.8,
      font: fontReg,
      color: hexRgb(255, 255, 255),
    });
    page.drawText(safePdfText(of.l2), {
      x: fx,
      y: footerY + 13,
      size: 5.8,
      font: fontReg,
      color: hexRgb(255, 255, 255),
    });
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
}

router.post(
  [
    "/:periodo/enviar-correo",
    "/memorandums/:periodo/enviar-correo",
    "/api/memorandums/:periodo/enviar-correo",
  ],
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      const {
        mailSessionId,
        remitenteEmail,
        remitentePassword,
        smtpHost,
        smtpPort,
        smtpSecure,
        asuntoBase,
        remitenteNombre,
        remitenteCargo,
        observacionAdicional,
        periodoTexto,
        fechaHoyTexto,
        firmaDataUrl,
        ccEmails,
        envios,
      } = req.body || {};

      const sesionActiva = getActiveMailSession(mailSessionId);
      const emailFrom = String(sesionActiva?.email || remitenteEmail || "")
        .trim()
        .toLowerCase();
      const passFrom = String(sesionActiva?.password || remitentePassword || "");

      if (!emailFrom || !passFrom) {
        return res.status(401).json({
          ok: false,
          message:
            "Tu sesión de correo expiró (30 min) o no has iniciado sesión de correo. Inicia sesión nuevamente.",
        });
      }

      if (!Array.isArray(envios) || envios.length === 0) {
        return res.status(400).json({
          ok: false,
          message: "No hay memorándums seleccionados para enviar.",
        });
      }

      const hostFinal = String(
        sesionActiva?.smtpHost || smtpHost || process.env.SMTP_HOST || "dragon.vivawebhost.com"
      ).trim();
      const portFinal = Number(sesionActiva?.smtpPort || smtpPort || process.env.SMTP_PORT || 465);
      const secureFinal =
        sesionActiva?.smtpSecure ??
        (typeof smtpSecure === "boolean"
          ? smtpSecure
          : process.env.SMTP_SECURE
          ? String(process.env.SMTP_SECURE).toLowerCase() === "true"
          : portFinal === 465);

      const listaCc = Array.isArray(ccEmails)
        ? ccEmails.map((c: unknown) => String(c || "").trim()).filter(Boolean)
        : String(ccEmails || "")
            .split(/[;,]/)
            .map((c) => c.trim())
            .filter(Boolean);

      const transporter = nodemailer.createTransport({
        host: hostFinal,
        port: portFinal,
        secure: secureFinal,
        auth: {
          user: emailFrom,
          pass: passFrom,
        },
        tls: {
          rejectUnauthorized: false,
        },
      });

      await transporter.verify();

      const resultados: Array<{
        id: string;
        nombre: string;
        para: string;
        enviado: boolean;
        error?: string;
      }> = [];

      for (const item of envios) {
        const para = String(item.destinatarioEmail || "").trim();
        const nombre = String(item.nombre || "Colaborador").trim();
        const codigo = String(item.codigoCorrelativo || "").trim();

        if (!para) {
          resultados.push({
            id: String(item.id || nombre),
            nombre,
            para: "",
            enviado: false,
            error: "Sin correo destinatario",
          });
          continue;
        }

        try {
          const filasHtml = (item.filasIndicadores || [])
            .map(
              (f: any) => `
                <tr>
                  <td style="border:1px solid #cbd5e1;padding:6px 8px;">${f.indicador || ""}</td>
                  <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${f.meta || ""}</td>
                  <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;font-weight:700;">${f.resultado || ""}</td>
                  <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${f.avance || "-"}</td>
                </tr>`
            )
            .join("");

          const htmlCuerpo = `
            <div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#0f172a;line-height:1.5;">
              <p>Estimado(a) <strong>${nombre}</strong> (${item.cargo || ""}):</p>
              <p>Se remite el <strong>Memorándum Nro. ${codigo}</strong> correspondiente al periodo <strong>${periodo}</strong>.</p>
              ${
                filasHtml
                  ? `<table style="width:100%;border-collapse:collapse;margin:12px 0;font-size:12px;">
                      <thead>
                        <tr style="background:#f1f5f9;">
                          <th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:left;">Indicador</th>
                          <th style="border:1px solid #cbd5e1;padding:6px 8px;">Meta</th>
                          <th style="border:1px solid #cbd5e1;padding:6px 8px;">Resultado</th>
                          <th style="border:1px solid #cbd5e1;padding:6px 8px;">% Avance</th>
                        </tr>
                      </thead>
                      <tbody>${filasHtml}</tbody>
                    </table>`
                  : ""
              }
              <p>Se adjunta el documento completo para su lectura, firma de cargo y seguimiento.</p>
              <p style="margin-top:16px;">Atentamente,<br/><strong>${emailFrom}</strong></p>
            </div>
          `;

          const asuntoFinal = `${asuntoBase || "Llamada de atención por bajo avance en el cumplimiento de metas comerciales"} – ${periodoTexto || periodo}.`;

          const pdfBuffer = await generarMemorandumPdfBuffer({
            codigoCorrelativo: codigo,
            nombre,
            cargo: String(item.cargo || ""),
            remitenteNombre: String(remitenteNombre || req.authUser?.razon || emailFrom),
            remitenteCargo: String(remitenteCargo || "Jefe Comercial"),
            asuntoCompleto: asuntoFinal,
            periodoTexto: String(periodoTexto || periodo),
            fechaHoyTexto: String(fechaHoyTexto || ""),
            observacionAdicional: String(observacionAdicional || ""),
            firmaDataUrl: String(firmaDataUrl || ""),
            filasIndicadores: item.filasIndicadores || [],
          });

          await transporter.sendMail({
            from: `"${req.authUser?.razon || emailFrom}" <${emailFrom}>`,
            to: para,
            ...(listaCc.length > 0 ? { cc: listaCc } : {}),
            subject: `${asuntoBase || "Memorándum COOPAC DILE"} — ${codigo}`,
            html: htmlCuerpo,
            attachments: [
              {
                filename: `Memorandum_${codigo.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`,
                content: pdfBuffer,
                contentType: "application/pdf",
              },
            ],
          });

          await transporter.sendMail({
            from: `"${req.authUser?.razon || emailFrom}" <${emailFrom}>`,
            to: para,
            ...(listaCc.length > 0 ? { cc: listaCc } : {}),
            subject: `${asuntoBase || "Memorándum COOPAC DILE"} — ${codigo}`,
            html: htmlCuerpo,
            attachments: item.htmlDocumento
              ? [
                  {
                    filename: `Memorandum_${codigo.replace(/[^a-zA-Z0-9_-]/g, "_")}.html`,
                    content: String(item.htmlDocumento),
                    contentType: "text/html; charset=utf-8",
                  },
                ]
              : [],
          });

          resultados.push({
            id: String(item.id || nombre),
            nombre,
            para,
            enviado: true,
          });
        } catch (sendErr: any) {
          resultados.push({
            id: String(item.id || nombre),
            nombre,
            para,
            enviado: false,
            error: sendErr?.message || "Error al enviar",
          });
        }
      }

      const enviadosOk = resultados.filter((r) => r.enviado).length;
      return res.json({
        ok: true,
        enviadosOk,
        total: resultados.length,
        resultados,
      });
    } catch (err: any) {
      console.error("Error POST /api/memorandums/:periodo/enviar-correo:", err);
      return res.status(500).json({
        ok: false,
        message: err?.message || "No se pudo autenticar o enviar con el correo corporativo.",
      });
    }
  }
);

export default router;