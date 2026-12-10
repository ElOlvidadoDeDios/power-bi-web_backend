// D:\Proyectos\power-bi-web_backend\src\routes\bonos.ts
import { Router, type Request, type Response, type IRouter } from "express";
import sql from "mssql";
import { pool } from "../lib/db";
import { AGENCY_NAMES, sqlCaseAgencia } from "../lib/agencies";
import { requireAuth, requireScope } from "../middlewares/auth";

const router: IRouter = Router();

const AGENCIAS_DIGITALES = new Set(["10", "11", "12", "13"]);

const AGENCIAS_CATALOGO: Record<string, string> = {
  "01": "Wanchaq",
  "02": "San Jerónimo",
  "03": "Quillabamba",
  "04": "Sicuani",
  "05": "Molino",
  "06": "Juliaca",
  "07": "Lima Los Olivos",
  "08": "Tica Tica",
  "09": "Magisterio",
  "10": "Lima SJL",
  "11": "Chiclayo",
  "12": "Arequipa",
  "13": "Pucallpa",
};

function getNombreAgenciaOficial(idAgencia: string, fallback?: string): string {
  const cod = String(idAgencia || "01").trim().padStart(2, "0");
  if (cod === "98") return "Normalización";
  return AGENCIAS_CATALOGO[cod] || AGENCY_NAMES[cod] || fallback || `Agencia ${cod}`;
}

export interface TramoBono {
  min: number;
  max?: number | null;
  valor: number;
}

export interface BonoCalidadNivel {
  nivel: string;
  moraPiso0Max: number;
  moraDeficienteMax: number;
  bono: number;
}

export interface PerfilBonoConfig {
  activo: boolean;
  aplica50PctPrimerMesOperaciones: boolean;
  comisionPorMiCumpa?: number;
  comisionMiCumpaMinCantidad?: number;
  modoBonoCalidad?: "MAX" | "SUMA";
  modoFormulaAdmin?:
    | "MULTIPLICATIVO"
    | "ADITIVO_CN_PCT"
    | "FIJO_CANDADO_DIGITAL"
    | "MULTIPLICATIVO_DIGITAL";
  bonoFijoDigitalAdmin?: number;
  candados: {
    operacionesMin?: number | null;
    fstpdCero?: boolean;
    fstpdPctMax?: number | null;
    mora1DiaMax?: number | null;
    moraPiso0Max?: number | null;
    moraVencidaMax?: number | null;
    crecimientoMin?: number | null;
    cumplimientoOpMinPct?: number | null;
    miCumpaMinCantidad?: number | null;
    miCumpaPorAsesorMin?: number | null;
    miCumpaMinPct?: number | null;
  };
  tramosBase: TramoBono[];
  tramosCrecimientoPct?: TramoBono[];
  multiplicadores: {
    crecimientoNeto?: TramoBono[];
    operaciones?: TramoBono[];
    sociosCrecimiento?: TramoBono[];
    moraPiso0?: TramoBono[];
    moraVencida?: TramoBono[];
    miCumpa?: TramoBono[];
  };
  adicionalMiCumpa?: TramoBono[];
  calidadCartera?: {
    activo: boolean;
    carteraMinima?: number;
    antiguedadMinMeses?: number;
    miCumpaMinCantidad?: number;
    cumplOpMinPct?: number;
    cumplCrecMinPct?: number;
    miCumpaMinPct?: number;
    niveles: BonoCalidadNivel[];
  };
}

export interface GestorNormalizacionItem {
  idAsesor: string;
  nombre: string;
  idAgencia?: string;
  carteraActual?: number | null;
  provReq?: number | null;
  provConst?: number | null;
  excesoDeficit?: number | null;
  activo?: boolean;
}

export interface RecuperadorReferenciaItem {
  idAsesor: string;
  nombre: string;
  idAgencia?: string;
  observacion?: string;
}

export interface NormalizacionConfig {
  activo: boolean;
  tramosExcesoDeficit: TramoBono[];
  gestoresManuales: GestorNormalizacionItem[];
  recuperadoresReferencia: RecuperadorReferenciaItem[];
}

export interface ConfigBonosPeriodo {
  consolidadaAsesor: PerfilBonoConfig;
  consolidadaAdmin: PerfilBonoConfig;
  digitalAsesor: PerfilBonoConfig;
  digitalAdmin: PerfilBonoConfig;
  normalizacion: NormalizacionConfig;
  overridesPorId: Record<
    string,
    {
      armaCartera?: boolean;
      primerMes?: boolean;
      sinSanciones?: boolean;
      excluidoManual?: boolean;
      baseOpOverride?: number;
      multCnOverride?: number;
      excesoDeficitOverride?: number;
      observacion?: string;
    }
  >;
}

const DEFAULT_GESTORES_NORMALIZACION: GestorNormalizacionItem[] = [];
const DEFAULT_RECUPERADORES_REFERENCIA: RecuperadorReferenciaItem[] = [];

const CODIGOS_EXCLUIDOS_COMERCIAL = new Set([
  "PRECASTIGO",
  "RJULI6",
  "RJULIACA",
  "RLIMA7",
  "RQUILLA3",
  "RSICUA4",
  "LHR5",
  "HTEJ5",
  "TKPN5",
  "GHVJ5",
  "OTA5",
  "SDHF5",
  "CMN5",
  "HQND5",
  "RTRES",
  "RUNO",
  "RDOS",
]);

let schemaBonosEnsured = false;

export function buildDefaultConfigBonos(): ConfigBonosPeriodo {
  return {
    consolidadaAsesor: {
      activo: true,
      aplica50PctPrimerMesOperaciones: true,
      comisionPorMiCumpa: 20,
      comisionMiCumpaMinCantidad: 4,
      modoBonoCalidad: "MAX",
      candados: {
        operacionesMin: 25,
        crecimientoMin: 25000,
        moraVencidaMax: 3.0,
        moraPiso0Max: 12.0,
        miCumpaMinCantidad: 4,
      },
      tramosBase: [
        { min: 25, valor: 1250 },
        { min: 30, valor: 1700 },
        { min: 35, valor: 2000 },
        { min: 40, valor: 2300 },
        { min: 45, valor: 2600 },
      ],
      multiplicadores: {
        crecimientoNeto: [
          { min: 25001, valor: 1.0 },
          { min: 30000, valor: 1.1 },
          { min: 35000, valor: 1.15 },
          { min: 40000, valor: 1.18 },
          { min: 50000.01, valor: 1.2 },
        ],
        sociosCrecimiento: [
          { min: 0, valor: 0.7 },
          { min: 1, valor: 0.8 },
          { min: 2, valor: 0.9 },
          { min: 3, valor: 1.0 },
          { min: 4, valor: 1.02 },
          { min: 5, valor: 1.05 },
          { min: 6, valor: 1.1 },
        ],
        moraPiso0: [
          { min: 0, max: 4.0, valor: 1.2 },
          { min: 4.0001, max: 5.0, valor: 1.18 },
          { min: 5.0001, max: 6.0, valor: 1.15 },
          { min: 6.0001, max: 7.0, valor: 1.12 },
          { min: 7.0001, max: 8.0, valor: 1.1 },
          { min: 8.0001, max: 9.0, valor: 1.0 },
          { min: 9.0001, max: 10.0, valor: 0.7 },
          { min: 10.0001, max: 12.0, valor: 0.5 },
        ],
        moraVencida: [
          { min: 0, max: 2.0, valor: 1.2 },
          { min: 2.0001, max: 2.1, valor: 1.18 },
          { min: 2.1001, max: 2.2, valor: 1.15 },
          { min: 2.2001, max: 2.3, valor: 1.12 },
          { min: 2.3001, max: 2.4, valor: 1.08 },
          { min: 2.4001, max: 2.5, valor: 1.0 },
          { min: 2.5001, max: 2.6, valor: 0.6 },
          { min: 2.6001, max: 3.0, valor: 0.75 },
        ],
      },
      calidadCartera: {
        activo: true,
        carteraMinima: 200000,
        antiguedadMinMeses: 6,
        miCumpaMinCantidad: 4,
        niveles: [
          { nivel: "Nivel 3", moraPiso0Max: 7.0, moraDeficienteMax: 1.9, bono: 1200 },
          { nivel: "Nivel 2", moraPiso0Max: 9.0, moraDeficienteMax: 2.5, bono: 1000 },
          { nivel: "Nivel 1", moraPiso0Max: 10.0, moraDeficienteMax: 2.7, bono: 600 },
        ],
      },
    },
    consolidadaAdmin: {
      activo: true,
      aplica50PctPrimerMesOperaciones: true,
      comisionPorMiCumpa: 0,
      comisionMiCumpaMinCantidad: 0,
      modoBonoCalidad: "SUMA",
      modoFormulaAdmin: "MULTIPLICATIVO",
      candados: {
        cumplimientoOpMinPct: 80,
        crecimientoMin: 200000,
        moraVencidaMax: 3.0,
        moraPiso0Max: 12.0,
        miCumpaPorAsesorMin: 4,
        miCumpaMinPct: 70,
      },
      tramosBase: [
        { min: 80, valor: 2000 },
        { min: 85, valor: 2500 },
        { min: 95, valor: 3000 },
        { min: 100, valor: 3500 },
      ],
      tramosCrecimientoPct: [],
      multiplicadores: {
        crecimientoNeto: [
          { min: 250000, valor: 1.0 },
          { min: 300000, valor: 1.1 },
          { min: 350000, valor: 1.15 },
          { min: 400000, valor: 1.18 },
          { min: 500000.01, valor: 1.2 },
        ],
        moraPiso0: [
          { min: 0, max: 5.0, valor: 1.2 },
          { min: 5.0001, max: 6.0, valor: 1.15 },
          { min: 6.0001, max: 7.0, valor: 1.12 },
          { min: 7.0001, max: 8.0, valor: 1.1 },
          { min: 8.0001, max: 9.0, valor: 1.0 },
          { min: 9.0001, max: 10.0, valor: 0.7 },
          { min: 10.0001, max: 999, valor: 0.5 },
        ],
        moraVencida: [
          { min: 0, max: 2.0, valor: 1.2 },
          { min: 2.0001, max: 2.2, valor: 1.15 },
          { min: 2.2001, max: 2.3, valor: 1.12 },
          { min: 2.3001, max: 2.4, valor: 1.08 },
          { min: 2.4001, max: 2.5, valor: 1.0 },
          { min: 2.5001, max: 2.6, valor: 0.6 },
          { min: 2.6001, max: 3.0, valor: 0.7 },
        ],
        sociosCrecimiento: [
          { min: 0, valor: 0.7 },
          { min: 1, valor: 0.8 },
          { min: 2, valor: 0.9 },
          { min: 3, valor: 1.0 },
          { min: 4, valor: 1.1 },
          { min: 5, valor: 1.15 },
          { min: 6, valor: 1.2 },
        ],
      },
      adicionalMiCumpa: [
        { min: 80, valor: 100 },
        { min: 90, valor: 200 },
        { min: 100, valor: 300 },
      ],
      calidadCartera: {
        activo: true,
        cumplOpMinPct: 75,
        cumplCrecMinPct: 30,
        miCumpaMinPct: 60,
        niveles: [
          { nivel: "Nivel 3", moraPiso0Max: 7.0, moraDeficienteMax: 2.0, bono: 2000 },
          { nivel: "Nivel 2", moraPiso0Max: 9.0, moraDeficienteMax: 2.5, bono: 1500 },
          { nivel: "Nivel 1", moraPiso0Max: 10.0, moraDeficienteMax: 2.7, bono: 1000 },
        ],
      },
    },
    digitalAsesor: {
      activo: true,
      aplica50PctPrimerMesOperaciones: true,
      comisionPorMiCumpa: 20,
      comisionMiCumpaMinCantidad: 4,
      candados: {
        operacionesMin: 25,
        fstpdCero: true,
        mora1DiaMax: 3.0,
        miCumpaMinCantidad: 4,
      },
      tramosBase: [
        { min: 30000, valor: 1000 },
        { min: 40000, valor: 1300 },
        { min: 50000, valor: 1500 },
        { min: 60000, valor: 2000 },
        { min: 70000, valor: 2300 },
      ],
      multiplicadores: {
        operaciones: [
          { min: 25, valor: 1.0 },
          { min: 30, valor: 1.1 },
          { min: 35, valor: 1.15 },
          { min: 40, valor: 1.2 },
          { min: 45, valor: 1.25 },
        ],
      },
    },
    digitalAdmin: {
      activo: true,
      aplica50PctPrimerMesOperaciones: true,
      comisionPorMiCumpa: 0,
      comisionMiCumpaMinCantidad: 0,
      modoFormulaAdmin: "MULTIPLICATIVO_DIGITAL",
      candados: {
        fstpdCero: true,
        mora1DiaMax: 3.0,
        miCumpaPorAsesorMin: 4,
      },
      tramosBase: [
        { min: 300000, valor: 1300 },
        { min: 400000, valor: 1500 },
        { min: 500000, valor: 1700 },
        { min: 600000, valor: 2000 },
        { min: 700000, valor: 2300 },
        { min: 800000, valor: 2500 },
        { min: 900000, valor: 2900 },
        { min: 1000000, valor: 3000 },
      ],
      multiplicadores: {
        operaciones: [
          { min: 250, valor: 1.0 },
          { min: 300, valor: 1.1 },
          { min: 350, valor: 1.2 },
          { min: 400, valor: 1.3 },
          { min: 450, valor: 1.4 },
        ],
        miCumpa: [
          { min: 0, valor: 0.7 },
          { min: 70, valor: 0.8 },
          { min: 80, valor: 0.9 },
          { min: 90, valor: 1.0 },
          { min: 100, valor: 1.05 },
          { min: 100.01, valor: 1.2 },
        ],
      },
    },
    normalizacion: {
      activo: true,
      tramosExcesoDeficit: [
        { min: -999999999, max: 6000, valor: 3000 },
        { min: 6000.01, max: 15000, valor: 2000 },
        { min: 15000.01, max: 999999999, valor: 0 },
      ],
      gestoresManuales: DEFAULT_GESTORES_NORMALIZACION.map((g) => ({ ...g })),
      recuperadoresReferencia: DEFAULT_RECUPERADORES_REFERENCIA.map((r) => ({ ...r })),
    },
    overridesPorId: {},
  };
}

function evalTramoAscendente(
  valor: number,
  tramos: TramoBono[] = [],
  factorPrimerTramo = 1
): number {
  const ordenados = [...tramos].sort((a, b) => a.min - b.min);
  let elegido = 0;
  for (let i = 0; i < ordenados.length; i++) {
    const t = ordenados[i];
    const umbral = i === 0 ? t.min * factorPrimerTramo : t.min;
    if (valor >= umbral) {
      elegido = t.valor;
    } else {
      break;
    }
  }
  return elegido;
}

function evalTramoMora(moraPct: number, tramos: TramoBono[] = []): number {
  const ordenados = [...tramos].sort(
    (a, b) => (a.max ?? a.min) - (b.max ?? b.min)
  );
  for (const t of ordenados) {
    const minVal = t.min ?? 0;
    const maxVal = t.max ?? Number.POSITIVE_INFINITY;
    if (moraPct >= minVal && moraPct <= maxVal) {
      return t.valor;
    }
  }
  return ordenados.length > 0 ? ordenados[ordenados.length - 1].valor : 1;
}

async function ensureSchemaBonos(): Promise<void> {
  if (schemaBonosEnsured) return;
  await pool.request().query(`
    IF OBJECT_ID(N'[DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo]', N'U') IS NULL
    BEGIN
      CREATE TABLE [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] (
        [Periodo]                VARCHAR(6) NOT NULL PRIMARY KEY,
        [Estado]                 VARCHAR(20) NOT NULL DEFAULT 'BORRADOR',
        [Config_Json]            NVARCHAR(MAX) NOT NULL,
        [Periodo_Origen]         VARCHAR(6) NULL,
        [Actualizado_Por]        VARCHAR(150) NULL,
        [Usuario_Rol]            VARCHAR(60) NULL,
        [Fecha_Actualizacion]    DATETIME NOT NULL DEFAULT GETDATE(),
        [Revisado_Riesgos_Por]   VARCHAR(150) NULL,
        [Fecha_Revision_Riesgos] DATETIME NULL,
        [Aprobado_Gerencia_Por]  VARCHAR(150) NULL,
        [Fecha_Aprobacion]       DATETIME NULL
      );
    END
  `);
  schemaBonosEnsured = true;
}

async function obtenerMetricasPeriodo(periodo: string, cfg: ConfigBonosPeriodo) {
  const idsNormalizacionSet = new Set<string>(
    (cfg.normalizacion?.gestoresManuales || [])
      .map((g) => String(g.idAsesor || "").trim().toUpperCase())
      .filter(Boolean)
  );

  const idsRecuperacionSet = new Set<string>(
    (cfg.normalizacion?.recuperadoresReferencia || [])
      .map((r) => String(r.idAsesor || "").trim().toUpperCase())
      .filter(Boolean)
  );

  const [asesoresRes, adminsRes, stockTodosRes, traspasosRes] = await Promise.all([
    pool
      .request()
      .input("Periodo", sql.VarChar(6), periodo)
      .query(`
        SET NOCOUNT ON;
        SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

        ;WITH AsesoresBase AS (
          SELECT
            UPPER(LTRIM(RTRIM(A.IdSAsesor))) AS IdSAsesor,
            MAX(COALESCE(NULLIF(LTRIM(RTRIM(A.AsesorNombresApellidos)), ''), NULLIF(LTRIM(RTRIM(A.Asesor)), ''), LTRIM(RTRIM(A.IdSAsesor)))) AS NombreAsesor,
            MAX(RIGHT('00' + LTRIM(RTRIM(ISNULL(A.IdSAgencia, '01'))), 2)) AS IdSAgencia,
            MAX(UPPER(LTRIM(RTRIM(ISNULL(A.Cargo, 'ANALISTA DE CREDITOS I'))))) AS Cargo,
            ISNULL(MAX(A.ColocacionNumMeta), 30) AS MetaOperaciones
          FROM [DWH_Gestion_Cartera].[dbo].[dim_asesor] A WITH (NOLOCK)
          WHERE A.Periodo = @Periodo
            AND ISNULL(A.IdSAsesor, '') <> ''
          GROUP BY UPPER(LTRIM(RTRIM(A.IdSAsesor)))
        ),
        HistorialPrevio AS (
          SELECT
            UPPER(LTRIM(RTRIM(IdSAsesor))) AS IdSAsesor,
            COUNT(DISTINCT RTRIM(LTRIM(Periodo))) AS MesesPrevios
          FROM [DWH_Gestion_Cartera].[dbo].[dim_asesor] WITH (NOLOCK)
          WHERE Periodo < @Periodo
          GROUP BY UPPER(LTRIM(RTRIM(IdSAsesor)))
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
            SUM(ISNULL(Cartera, 0)) AS CarteraActual,
            SUM(ISNULL(Mora9, 0)) AS Mora9Stock,
            SUM(ISNULL(Mora31, 0)) AS Mora31Stock,
            SUM(ISNULL(Mora150, 0)) AS Mora150,
            SUM(ISNULL(Varios, 0)) AS Varios,
            MAX(ISNULL(TEA, 0)) AS TEA,
            SUM(ISNULL(NroSocios, 0)) AS NroSocios,
            SUM(ISNULL(NroSociosAnterior, 0)) AS NroSociosAnterior,
            SUM(ISNULL(NroSociosRecuperacion, 0)) AS NroSociosRecuperacion,
            SUM(ISNULL(CreditosActivos, 0)) AS CreditosActivos,
            SUM(ISNULL(NSociosMora30, 0)) AS NSociosMora30,
            SUM(ISNULL(Ingresos, 0)) AS Ingresos,
            SUM(ISNULL(CarteraActualAnio, 0)) AS CarteraActualAnio,
            SUM(ISNULL(M30ActualAnio, 0)) AS M30ActualAnio,
            SUM(ISNULL(CreditosFSTPD, 0)) AS CreditosFSTPD,
            SUM(ISNULL(SaldoFSTPD, 0)) AS SaldoFSTPD,
            SUM(ISNULL(CarteraOrigen, 0)) AS CarteraOrigen,
            SUM(ISNULL(M30Origen, 0)) AS M30Origen,
            SUM(ISNULL(CreditosFSTPD_Origen, 0)) AS CreditosFSTPD_Origen,
            SUM(ISNULL(SaldoFSTPD_Origen, 0)) AS SaldoFSTPD_Origen,
            SUM(ISNULL(ProvRequerida, 0)) AS ProvRequerida,
            SUM(ISNULL(ProvConstituida, 0)) AS ProvConstituida,
            SUM(ISNULL(ExcesoDeficit, 0)) AS ExcesoDeficit,
            SUM(ISNULL(MiCumpa, 0)) AS MiCumpaCount
          FROM [DWH_Gestion_Cartera].[dbo].[vw_fct_stock_completo]
          WHERE Periodo = @Periodo
          GROUP BY UPPER(LTRIM(RTRIM(IdSAsesor)))
        ),
        MoraProd AS (
          SELECT
            UPPER(LTRIM(RTRIM(IdSAsesor))) AS IdSAsesor,
            SUM(ISNULL(Cartera_Producto, 0)) AS CarteraMoraBase,
            SUM(ISNULL(Mora_1_Dia, 0)) AS Mora1DiaMonto,
            SUM(ISNULL(Mora_CPP_4, 0)) AS MoraPiso0Monto,
            SUM(ISNULL(Mora_Deficiente_31, 0)) AS MoraDeficienteMonto
          FROM [DWH_Gestion_Cartera].[dbo].[fct_mora_por_producto] WITH (NOLOCK)
          WHERE RTRIM(LTRIM(Periodo)) = @Periodo
            AND ISNULL(Area_Cartera, 'COMERCIAL') = 'COMERCIAL'
            AND ISNULL(IdSAsesor, 'SIN_ASESOR') <> 'SIN_ASESOR'
          GROUP BY UPPER(LTRIM(RTRIM(IdSAsesor)))
        )
        SELECT
          AB.IdSAsesor,
          AB.NombreAsesor,
          AB.IdSAgencia AS IdAgencia,
          ${sqlCaseAgencia("AB.IdSAgencia")} AS Agencia,
          AB.Cargo,
          ISNULL(HP.MesesPrevios, 0) AS MesesPrevios,
          ISNULL(FM.Operaciones, 0) AS Operaciones,
          ISNULL(FM.Desembolsado, 0) AS Desembolsado,
          ISNULL(FM.Repagos, 0) AS Repagos,
          ISNULL(AB.MetaOperaciones, 30) AS MetaOperaciones,
          ISNULL(SA.CarteraActual, 0) AS CarteraActual,
          ISNULL(SA.Mora9Stock, 0) AS Mora9,
          ISNULL(SA.Mora31Stock, 0) AS Mora31,
          ISNULL(SA.Mora150, 0) AS Mora150,
          ISNULL(SA.Varios, 0) AS Varios,
          ROUND(ISNULL(SA.TEA, 0), 2) AS TEA,
          (ISNULL(FM.Desembolsado, 0) - ISNULL(FM.Repagos, 0)) AS Crecimiento,
          ((ISNULL(FM.Desembolsado, 0) - ISNULL(FM.Repagos, 0)) - CASE WHEN @Periodo >= '202612' THEN CASE WHEN AB.IdSAgencia IN ('10', '11', '12', '13') THEN 0 ELSE ISNULL(SA.Mora31Stock, 0) END ELSE ISNULL(SA.Mora150, 0) END) AS CrecimientoNeto,
          ISNULL(SA.NroSocios, 0) AS NroSocios,
          ISNULL(SA.NroSociosAnterior, 0) AS NroSociosAnterior,
          ISNULL(SA.NroSociosRecuperacion, 0) AS NroSociosRecuperacion,
          (ISNULL(SA.NroSocios, 0) - ISNULL(SA.NroSociosAnterior, 0)) AS CrecimientoSocios,
          ISNULL(SA.CreditosActivos, 0) AS CreditosActivos,
          ISNULL(SA.NSociosMora30, 0) AS NSociosMora30,
          ISNULL(SA.Ingresos, 0) AS Ingresos,
          ISNULL(SA.CarteraActualAnio, 0) AS CarteraActualAnio,
          ISNULL(SA.M30ActualAnio, 0) AS M30ActualAnio,
          ISNULL(SA.CarteraOrigen, 0) AS CarteraOrigen,
          ISNULL(SA.M30Origen, 0) AS M30Origen,
          ISNULL(SA.ProvRequerida, 0) AS ProvRequerida,
          ISNULL(SA.ProvConstituida, 0) AS ProvConstituida,
          ISNULL(SA.ExcesoDeficit, 0) AS ExcesoDeficit,
          ISNULL(SA.MiCumpaCount, 0) AS MiCumpaCount,
          ISNULL(SA.CreditosFSTPD, 0) AS MoraFstpdCount,
          ISNULL(SA.SaldoFSTPD, 0) AS SaldoFstpd,
          ISNULL(SA.CreditosFSTPD_Origen, 0) AS MoraFstpdOrigenCount,
          ISNULL(SA.SaldoFSTPD_Origen, 0) AS SaldoFstpdOrigen,
          CASE WHEN ISNULL(SA.CarteraActualAnio, 0) > 0
            THEN ROUND((ISNULL(SA.SaldoFSTPD, 0) / SA.CarteraActualAnio) * 100.0, 4)
            ELSE 0 END AS FstpdActualPct,
          CASE WHEN COALESCE(NULLIF(MP.CarteraMoraBase, 0), NULLIF(SA.CarteraActual, 0), 0) > 0
            THEN ROUND((ISNULL(MP.Mora1DiaMonto, 0) / COALESCE(NULLIF(MP.CarteraMoraBase, 0), SA.CarteraActual)) * 100.0, 4)
            ELSE 0 END AS Mora1DiaPct,
          CASE WHEN COALESCE(NULLIF(SA.CarteraActual, 0), NULLIF(MP.CarteraMoraBase, 0), 0) > 0
            THEN ROUND((COALESCE(SA.Mora9Stock, MP.MoraPiso0Monto, 0) / COALESCE(NULLIF(SA.CarteraActual, 0), MP.CarteraMoraBase)) * 100.0, 4)
            ELSE 0 END AS MoraPiso0Pct,
          CASE WHEN COALESCE(NULLIF(SA.CarteraActual, 0), NULLIF(MP.CarteraMoraBase, 0), 0) > 0
            THEN ROUND((COALESCE(SA.Mora31Stock, MP.MoraDeficienteMonto, 0) / COALESCE(NULLIF(SA.CarteraActual, 0), MP.CarteraMoraBase)) * 100.0, 4)
            ELSE 0 END AS MoraVencidaPct,
          CASE WHEN COALESCE(NULLIF(SA.CarteraActual, 0), NULLIF(MP.CarteraMoraBase, 0), 0) > 0
            THEN ROUND((COALESCE(SA.Mora31Stock, MP.MoraDeficienteMonto, 0) / COALESCE(NULLIF(SA.CarteraActual, 0), MP.CarteraMoraBase)) * 100.0, 4)
            ELSE 0 END AS MoraDeficientePct
        FROM AsesoresBase AB
        LEFT JOIN HistorialPrevio HP ON HP.IdSAsesor = AB.IdSAsesor
        LEFT JOIN FlowMes FM ON FM.IdSAsesor = AB.IdSAsesor
        LEFT JOIN StockAct SA ON SA.IdSAsesor = AB.IdSAsesor
        LEFT JOIN MoraProd MP ON MP.IdSAsesor = AB.IdSAsesor
        ORDER BY AB.IdSAgencia, AB.NombreAsesor;
      `),

    pool
      .request()
      .input("Periodo", sql.VarChar(6), periodo)
      .query(`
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
            MAX(LTRIM(RTRIM(ISNULL(Nombre, '')))) AS NombreAdministrador,
            MAX(LTRIM(RTRIM(ISNULL(Celular, '')))) AS Celular
          FROM [DWH_Gestion_Cartera].[dbo].[dim_administrador] WITH (NOLOCK)
          WHERE RTRIM(LTRIM(Periodo)) = @Periodo
          GROUP BY RIGHT('00' + LTRIM(RTRIM(ISNULL(IdSAgencia, '01'))), 2)
        ),
        AntiguedadAgencia AS (
          SELECT
            RIGHT('00' + LTRIM(RTRIM(ISNULL(IdSAgencia, '01'))), 2) AS IdSAgencia,
            COUNT(DISTINCT RTRIM(LTRIM(Periodo))) AS MesesAgencia
          FROM [DWH_Gestion_Cartera].[dbo].[dim_asesor] WITH (NOLOCK)
          WHERE Periodo <= @Periodo
          GROUP BY RIGHT('00' + LTRIM(RTRIM(ISNULL(IdSAgencia, '01'))), 2)
        ),
        MetasAgencia AS (
          SELECT
            RIGHT('00' + LTRIM(RTRIM(CAST(IdSAgencia AS VARCHAR(5)))), 2) AS IdSAgencia,
            SUM(CASE WHEN ISNULL(ColocacionNumMetaAjus, 0) > 0 THEN ColocacionNumMetaAjus ELSE ISNULL(ColocacionNumMeta, 0) END) AS MetaOperacionesAgencia,
            SUM(CASE WHEN ISNULL(ColocacionMontoMetaAjus, 0) > 0 THEN ColocacionMontoMetaAjus ELSE ISNULL(ColocacionMontoMeta, 0) END) AS MetaMontoAgencia,
            SUM(CASE WHEN ISNULL(CrecimientoMetaAjus, 0) > 0 THEN CrecimientoMetaAjus ELSE ISNULL(CrecimientoMeta, 0) END) AS MetaCrecimientoAgencia
          FROM [dm_productividad].[dbo].[FctMensual] WITH (NOLOCK)
          WHERE RTRIM(LTRIM(Periodo)) = @Periodo
          GROUP BY RIGHT('00' + LTRIM(RTRIM(CAST(IdSAgencia AS VARCHAR(5)))), 2)
        )
        SELECT
          A.IdSAgencia AS IdAgencia,
          A.NombreAgencia AS Agencia,
          COALESCE(NULLIF(AP.NombreAdministrador, ''), 'ADMINISTRADOR ' + UPPER(A.NombreAgencia)) AS NombreAdministrador,
          ISNULL(AP.Celular, '') AS Celular,
          ISNULL(AA.MesesAgencia, 1) AS MesesAgencia,
          ISNULL(MA.MetaOperacionesAgencia, 0) AS MetaOperacionesAgencia,
          ISNULL(MA.MetaMontoAgencia, 0) AS MetaMontoAgencia,
          ISNULL(MA.MetaCrecimientoAgencia, 0) AS MetaCrecimientoAgencia
        FROM Agencias A
        LEFT JOIN AdminPeriodo AP ON AP.IdSAgencia = A.IdSAgencia
        LEFT JOIN AntiguedadAgencia AA ON AA.IdSAgencia = A.IdSAgencia
        LEFT JOIN MetasAgencia MA ON MA.IdSAgencia = A.IdSAgencia
        ORDER BY A.IdSAgencia;
      `),

    pool
      .request()
      .input("Periodo", sql.VarChar(6), periodo)
      .query(`
        SET NOCOUNT ON;
        SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

        SELECT
          UPPER(LTRIM(RTRIM(S.IdSAsesor))) AS IdSAsesor,
          MAX(COALESCE(NULLIF(LTRIM(RTRIM(S.AsesorNombresApellidos)), ''), LTRIM(RTRIM(S.IdSAsesor)))) AS NombreAsesor,
          MAX(RIGHT('00' + LTRIM(RTRIM(ISNULL(S.IdSAgencia, '98'))), 2)) AS IdAgencia,
          SUM(ISNULL(S.Cartera, 0)) AS CarteraActual,
          SUM(ISNULL(S.ProvRequerida, 0)) AS ProvRequerida,
          SUM(ISNULL(S.ProvConstituida, 0)) AS ProvConstituida,
          SUM(ISNULL(S.ExcesoDeficit, 0)) AS ExcesoDeficit
        FROM [DWH_Gestion_Cartera].[dbo].[vw_fct_stock_completo] S
        WHERE RTRIM(LTRIM(S.Periodo)) = @Periodo
          AND ISNULL(S.IdSAsesor, '') <> ''
        GROUP BY UPPER(LTRIM(RTRIM(S.IdSAsesor)));
      `),

    pool
      .request()
      .input("Periodo", sql.VarChar(6), periodo)
      .query(`
        SET NOCOUNT ON;
        SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

        IF OBJECT_ID('[DWH_Gestion_Cartera].[dbo].[fct_traspasos_recuperacion]', 'U') IS NOT NULL
        BEGIN
          SELECT
            UPPER(LTRIM(RTRIM([IdSAsesor_Destino]))) AS IdSAsesor,
            MAX(UPPER(LTRIM(RTRIM(ISNULL([Analista_Destino], [IdSAsesor_Destino]))))) AS NombreDestino,
            MAX(RIGHT('00' + LTRIM(RTRIM(ISNULL([IdSAgencia], '98'))), 2)) AS IdAgencia,
            COUNT(DISTINCT [Cuenta]) AS NroSocios,
            COUNT([Pagare]) AS NroCreditos,
            SUM(ISNULL([Saldo_Origen], 0)) AS SaldoTransferido,
            SUM(ISNULL([Saldo_Actual], 0)) AS CarteraActual,
            SUM(ISNULL([Saldo_Origen] - [Saldo_Actual], 0)) AS CapitalRecuperado,
            SUM(ISNULL([Saldo_Vencido_Actual], 0)) AS SaldoVencido
          FROM [DWH_Gestion_Cartera].[dbo].[fct_traspasos_recuperacion] WITH (NOLOCK)
          WHERE RTRIM(LTRIM([Periodo])) = @Periodo
            AND ISNULL([IdSAsesor_Destino], '') <> ''
          GROUP BY UPPER(LTRIM(RTRIM([IdSAsesor_Destino])));
        END
      `),
  ]);

  const todosRegistros = asesoresRes.recordset || [];
  const stockPorId = new Map<string, any>();
  for (const s of stockTodosRes.recordset || []) {
    stockPorId.set(String(s.IdSAsesor || "").trim().toUpperCase(), s);
  }
  const traspasosPorId = new Map<string, any>();
  for (const t of traspasosRes.recordset || []) {
    traspasosPorId.set(String(t.IdSAsesor || "").trim().toUpperCase(), t);
  }
  const asesoresMapById = new Map<string, any>();
  for (const r of todosRegistros) {
    asesoresMapById.set(String(r.IdSAsesor || "").trim().toUpperCase(), r);
  }

  const esNormalizacion = (r: any) => {
    const cargo = String(r.Cargo || "").toUpperCase();
    const id = String(r.IdSAsesor || "").trim().toUpperCase();
    return idsNormalizacionSet.has(id) || cargo.includes("NORMALIZ") || id.endsWith("N");
  };
  const esRecuperador = (r: any) => {
    const cargo = String(r.Cargo || "").toUpperCase();
    const id = String(r.IdSAsesor || "").trim().toUpperCase();
    return (
      !esNormalizacion(r) &&
      (idsRecuperacionSet.has(id) || (cargo.includes("RECUPER") && !cargo.includes("NORMALIZ")))
    );
  };

  const asesores = todosRegistros.filter((r: any) => {
    const id = String(r.IdSAsesor || "").trim().toUpperCase();
    return !esNormalizacion(r) && !esRecuperador(r) && !CODIGOS_EXCLUIDOS_COMERCIAL.has(id);
  });

  const listaManualNorm = cfg.normalizacion?.gestoresManuales || [];
  const normalizacion: any[] = [];
  const yaIncluidosNorm = new Set<string>();

  for (const item of listaManualNorm) {
    const id = String(item.idAsesor || "").trim().toUpperCase();
    if (!id) continue;
    yaIncluidosNorm.add(id);
    const dbRow = asesoresMapById.get(id) || stockPorId.get(id);
    const traspRow = traspasosPorId.get(id);

    const carteraBase = Number(dbRow?.CarteraActual || traspRow?.CarteraActual || 0);
    const provReqBase = Number(dbRow?.ProvRequerida || 0);
    const provConstBase = Number(dbRow?.ProvConstituida || 0);
    const excDefBase = Number(dbRow?.ExcesoDeficit || traspRow?.CapitalRecuperado || 0);

    normalizacion.push({
      IdSAsesor: id,
      NombreAsesor: String(
        item.nombre || dbRow?.NombreAsesor || traspRow?.NombreDestino || id
      )
        .trim()
        .toUpperCase(),
      IdAgencia: String(item.idAgencia || dbRow?.IdAgencia || traspRow?.IdAgencia || "98").padStart(
        2,
        "0"
      ),
      Cargo: "NORMALIZACIÓN",
      CarteraActual: item.carteraActual != null ? Number(item.carteraActual) : carteraBase,
      ProvRequerida: item.provReq != null ? Number(item.provReq) : provReqBase,
      ProvConstituida: item.provConst != null ? Number(item.provConst) : provConstBase,
      ExcesoDeficit: item.excesoDeficit != null ? Number(item.excesoDeficit) : excDefBase,
      activo: item.activo !== false,
    });
  }

  for (const r of todosRegistros) {
    const id = String(r.IdSAsesor || "").trim().toUpperCase();
    if (esNormalizacion(r) && !yaIncluidosNorm.has(id)) {
      yaIncluidosNorm.add(id);
      normalizacion.push({
        ...r,
        Cargo: "NORMALIZACIÓN",
        activo: true,
      });
    }
  }

  const listaManualRec = cfg.normalizacion?.recuperadoresReferencia || [];
  const recuperadoresEnriquecidos = listaManualRec.map((rec: any) => {
    const id = String(rec.idAsesor || "").trim().toUpperCase();
    const dbRow = asesoresMapById.get(id) || stockPorId.get(id);
    const traspRow = traspasosPorId.get(id);

    return {
      idAsesor: id,
      nombre: String(rec.nombre || dbRow?.NombreAsesor || traspRow?.NombreDestino || id)
        .trim()
        .toUpperCase(),
      idAgencia: String(rec.idAgencia || dbRow?.IdAgencia || traspRow?.IdAgencia || "98").padStart(
        2,
        "0"
      ),
      carteraActual: Number(dbRow?.CarteraActual || traspRow?.CarteraActual || 0),
      saldoTransferido: Number(traspRow?.SaldoTransferido || 0),
      capitalRecuperado: Number(traspRow?.CapitalRecuperado || dbRow?.Repagos || 0),
      nroSocios: Number(traspRow?.NroSocios || dbRow?.NroSocios || 0),
      provReq: Number(dbRow?.ProvRequerida || 0),
      provConst: Number(dbRow?.ProvConstituida || 0),
      excesoDeficit: Number(dbRow?.ExcesoDeficit || 0),
    };
  });

  return {
    asesores,
    normalizacion,
    recuperadores: recuperadoresEnriquecidos,
    administradores: adminsRes.recordset || [],
  };
}

function evaluarAsesor(row: any, cfg: ConfigBonosPeriodo) {
  const id = String(row.IdSAsesor || "").toUpperCase();
  const idAgencia = String(row.IdAgencia || "01").padStart(2, "0");
  const esDigital = AGENCIAS_DIGITALES.has(idAgencia);
  const perfilCfg = esDigital ? cfg.digitalAsesor : cfg.consolidadaAsesor;
  const ov = cfg.overridesPorId?.[id] || {};

  const primerMes = ov.primerMes ?? Number(row.MesesPrevios || 0) === 0;
  const armaCartera = ov.armaCartera ?? false;
  const factorOp = primerMes && perfilCfg.aplica50PctPrimerMesOperaciones ? 0.5 : 1;

  const operaciones = Number(row.Operaciones || 0);
  const crecimientoNeto = Number(row.CrecimientoNeto || 0);
  const crecimientoSocios = Number(row.CrecimientoSocios || 0);
  const miCumpa = Number(row.MiCumpaCount || 0);
  const mora1Dia = Number(row.Mora1DiaPct || 0);
  const moraPiso0 = Number(row.MoraPiso0Pct || 0);
  const moraVencida = Number(row.MoraVencidaPct || 0);
  const moraDeficiente = Number(row.MoraDeficientePct || 0);
  const moraFstpd = Number(row.MoraFstpdCount || 0);
  const saldoFstpd = Number(row.SaldoFstpd || 0);
  const fstpdActualPct = Number(row.FstpdActualPct || 0);
  const moraFstpdOrigen = Number(row.MoraFstpdOrigenCount || 0);
  const saldoFstpdOrigen = Number(row.SaldoFstpdOrigen || 0);
  const carteraActual = Number(row.CarteraActual || 0);
  const antiguedadMeses = Number(row.MesesPrevios || 0) + 1;

  const motivosFallo: string[] = [];
  if (ov.excluidoManual) motivosFallo.push("Excluido manualmente por Gerencia/Riesgos");

  if (perfilCfg.candados?.operacionesMin != null) {
    const minOpReq = Number(perfilCfg.candados.operacionesMin) * factorOp;
    if (operaciones < minOpReq) {
      motivosFallo.push(
        `Operaciones (${operaciones}) < ${minOpReq} mínimas requeridas`
      );
    }
  }

  if (perfilCfg.candados.fstpdCero && moraFstpd > 0) {
    motivosFallo.push(
      `Candado FSTPD incumplido (${moraFstpd} créditos · S/ ${saldoFstpd.toLocaleString()})`
    );
  }
  if (
    perfilCfg.candados.fstpdPctMax != null &&
    fstpdActualPct > perfilCfg.candados.fstpdPctMax
  ) {
    motivosFallo.push(
      `FSTPD (${fstpdActualPct.toFixed(2)}%) > ${perfilCfg.candados.fstpdPctMax}%`
    );
  }
  if (perfilCfg.candados.mora1DiaMax != null) {
    const moraRefDigital = mora1Dia > 0 ? mora1Dia : moraPiso0;
    if (moraRefDigital > perfilCfg.candados.mora1DiaMax) {
      motivosFallo.push(
        `Mora 1 día / >3d (${moraRefDigital.toFixed(2)}%) > ${perfilCfg.candados.mora1DiaMax}%`
      );
    }
  }
  if (perfilCfg.candados.moraPiso0Max != null && moraPiso0 > perfilCfg.candados.moraPiso0Max) {
    motivosFallo.push(
      `Mora piso 0 (${moraPiso0.toFixed(2)}%) > ${perfilCfg.candados.moraPiso0Max}%`
    );
  }
  if (perfilCfg.candados.moraVencidaMax != null && moraVencida > perfilCfg.candados.moraVencidaMax) {
    motivosFallo.push(`Mora vencida (${moraVencida.toFixed(2)}%) > ${perfilCfg.candados.moraVencidaMax}%`);
  }
  if (perfilCfg.candados.crecimientoMin != null && crecimientoNeto < perfilCfg.candados.crecimientoMin) {
    motivosFallo.push(
      `Crecimiento neto (S/ ${crecimientoNeto.toLocaleString()}) < S/ ${perfilCfg.candados.crecimientoMin.toLocaleString()}`
    );
  }
  if (perfilCfg.candados.miCumpaMinCantidad != null && miCumpa < perfilCfg.candados.miCumpaMinCantidad) {
    motivosFallo.push(`Mi Cumpa (${miCumpa}) < ${perfilCfg.candados.miCumpaMinCantidad} seguros`);
  }

  const cumpleCandados = motivosFallo.length === 0;
  let bonoBase = 0;
  let multCrecimiento = 1;
  let multOperaciones = 1;
  let multSocios = 1;
  let multMoraPiso0 = 1;
  let multMoraVencida = 1;
  let bonoVariable = 0;

  if (cumpleCandados) {
    if (esDigital) {
      bonoBase =
        ov.baseOpOverride ??
        evalTramoAscendente(crecimientoNeto, perfilCfg.tramosBase, 1);
      multOperaciones = evalTramoAscendente(
        operaciones,
        perfilCfg.multiplicadores.operaciones,
        factorOp
      );
      bonoVariable = Math.round(bonoBase * multOperaciones * 100) / 100;
    } else {
      bonoBase =
        ov.baseOpOverride ??
        evalTramoAscendente(operaciones, perfilCfg.tramosBase, factorOp);
      multCrecimiento =
        ov.multCnOverride ??
        evalTramoAscendente(
          crecimientoNeto,
          perfilCfg.multiplicadores.crecimientoNeto,
          1
        );
      multSocios = armaCartera
        ? 1
        : evalTramoAscendente(
            crecimientoSocios,
            perfilCfg.multiplicadores.sociosCrecimiento,
            1
          );
      multMoraPiso0 = evalTramoMora(moraPiso0, perfilCfg.multiplicadores.moraPiso0);
      multMoraVencida = evalTramoMora(moraVencida, perfilCfg.multiplicadores.moraVencida);

      bonoVariable =
        Math.round(
          bonoBase * multCrecimiento * multSocios * multMoraPiso0 * multMoraVencida * 100
        ) / 100;
    }
  }

  let bonoCalidad = 0;
  let nivelCalidad = "No aplica";
  if (!esDigital && perfilCfg.calidadCartera?.activo && !ov.excluidoManual) {
    const cc = perfilCfg.calidadCartera;
    const cumpleBaseCalidad =
      miCumpa >= (cc.miCumpaMinCantidad ?? 3) &&
      (carteraActual >= (cc.carteraMinima ?? 200000) ||
        (armaCartera && antiguedadMeses >= (cc.antiguedadMinMeses ?? 6)));

    if (cumpleBaseCalidad) {
      const nivelesOrdenados = [...cc.niveles].sort((a, b) => b.bono - a.bono);
      for (const nv of nivelesOrdenados) {
        if (moraPiso0 <= nv.moraPiso0Max && moraDeficiente <= nv.moraDeficienteMax) {
          bonoCalidad = nv.bono;
          nivelCalidad = nv.nivel;
          break;
        }
      }
    }
  }

  const tarifaMiCumpa = Number(perfilCfg.comisionPorMiCumpa ?? 20);
  const minSegurosComision = Number(perfilCfg.comisionMiCumpaMinCantidad ?? 1);
  const comisionMiCumpa =
    ov.excluidoManual || miCumpa < minSegurosComision
      ? 0
      : Math.round(miCumpa * tarifaMiCumpa * 100) / 100;

  const modoCalidad: "MAX" | "SUMA" = perfilCfg.modoBonoCalidad || "MAX";
  const bonoBaseCalculado =
    modoCalidad === "MAX"
      ? Math.max(bonoVariable, bonoCalidad)
      : bonoVariable + bonoCalidad;

  const bonoTotal = Math.round((bonoBaseCalculado + comisionMiCumpa) * 100) / 100;

  return {
    id,
    nombre: row.NombreAsesor,
    idAgencia,
    agencia: getNombreAgenciaOficial(idAgencia, row.Agencia),
    grupoAgencia: esDigital ? "DIGITAL" : "CONSOLIDADA",
    cargo: row.Cargo,
    primerMes,
    armaCartera,
    metricas: {
      operaciones,
      crecimientoNeto,
      crecimientoSocios,
      miCumpa,
      mora1Dia: Math.round(mora1Dia * 100) / 100,
      moraPiso0: Math.round(moraPiso0 * 100) / 100,
      moraVencida: Math.round(moraVencida * 100) / 100,
      moraDeficiente: Math.round(moraDeficiente * 100) / 100,
      moraFstpd,
      saldoFstpd,
      fstpdActualPct: Math.round(fstpdActualPct * 100) / 100,
      moraFstpdOrigen,
      saldoFstpdOrigen,
      carteraActual,
      antiguedadMeses,
    },
    cumpleCandados,
    motivosFallo,
    detalleCalculo: {
      bonoBase,
      multCrecimiento,
      multOperaciones,
      multSocios,
      multMoraPiso0,
      multMoraVencida,
      bonoVariable,
      bonoCalidad,
      nivelCalidad,
      comisionMiCumpa,
      modoCalidad,
    },
    bonoTotal,
  };
}

function evaluarAdministrador(
  adminRow: any,
  asesoresAgencia: any[],
  cfg: ConfigBonosPeriodo
) {
  const idAgencia = String(adminRow.IdAgencia || "01").padStart(2, "0");
  const key = `ADMIN_${idAgencia}`;
  const esDigital = AGENCIAS_DIGITALES.has(idAgencia);
  const perfilCfg = esDigital ? cfg.digitalAdmin : cfg.consolidadaAdmin;
  const ov = cfg.overridesPorId?.[key] || {};

  const primerMes = ov.primerMes ?? Number(adminRow.MesesAgencia || 1) <= 1;
  const sinSanciones = ov.sinSanciones ?? true;
  const factorOp = primerMes && perfilCfg.aplica50PctPrimerMesOperaciones ? 0.5 : 1;

  const nAsesores = Math.max(1, asesoresAgencia.length);
  const operaciones = asesoresAgencia.reduce((acc, a) => acc + Number(a.Operaciones || 0), 0);
  const metaOpFctMensual = Number(adminRow.MetaOperacionesAgencia || 0);
  const metaOpAsesores = asesoresAgencia.reduce(
    (acc, a) => acc + Number(a.MetaOperaciones || 0),
    0
  );
  const metaOperaciones = metaOpFctMensual > 0 ? metaOpFctMensual : metaOpAsesores;
  const cumplOpPct =
    metaOperaciones > 0 ? Math.round((operaciones / metaOperaciones) * 10000) / 100 : 0;

  const crecimientoNeto = asesoresAgencia.reduce(
    (acc, a) => acc + Number(a.CrecimientoNeto || 0),
    0
  );
  const metaCrecimiento =
    Number(adminRow.MetaCrecimientoAgencia || 0) ||
    Number(adminRow.MetaMontoAgencia || 0) ||
    metaOperaciones * 1000;
  const cumplCrecPct =
    metaCrecimiento > 0 ? Math.round((crecimientoNeto / metaCrecimiento) * 10000) / 100 : 0;

  const crecimientoSociosTotal = asesoresAgencia.reduce(
    (acc, a) => acc + Number(a.CrecimientoSocios || 0),
    0
  );
  const promedioSociosPorAsesor = Math.round((crecimientoSociosTotal / nAsesores) * 100) / 100;

  const miCumpaTotal = asesoresAgencia.reduce((acc, a) => acc + Number(a.MiCumpaCount || 0), 0);
  const factorMcAsesor = Number(perfilCfg.candados?.miCumpaPorAsesorMin ?? 4);
  const metaMiCumpa = esDigital ? 40 : nAsesores * factorMcAsesor;
  const miCumpaPct =
    metaMiCumpa > 0 ? Math.round((miCumpaTotal / metaMiCumpa) * 10000) / 100 : 0;

  const moraFstpd = asesoresAgencia.reduce((acc, a) => acc + Number(a.MoraFstpdCount || 0), 0);
  const saldoFstpd =
    Math.round(
      asesoresAgencia.reduce((acc, a) => acc + Number(a.SaldoFstpd || 0), 0) * 100
    ) / 100;
  const carteraActualAnioTotal = asesoresAgencia.reduce(
    (acc, a) => acc + Number(a.CarteraActualAnio || 0),
    0
  );
  const fstpdActualPct =
    carteraActualAnioTotal > 0
      ? Math.round((saldoFstpd / carteraActualAnioTotal) * 10000) / 100
      : 0;
  const carteraTotal = asesoresAgencia.reduce((acc, a) => acc + Number(a.CarteraActual || 0), 0);

  const pond = (campo: string): number => {
    if (carteraTotal <= 0) return 0;
    const suma = asesoresAgencia.reduce(
      (acc, a) => acc + Number(a[campo] || 0) * Number(a.CarteraActual || 0),
      0
    );
    return Math.round((suma / carteraTotal) * 10000) / 10000;
  };

  const mora1Dia = pond("Mora1DiaPct");
  const moraPiso0 = pond("MoraPiso0Pct");
  const moraVencida = pond("MoraVencidaPct");
  const moraDeficiente = pond("MoraDeficientePct");

  const motivosFallo: string[] = [];
  if (ov.excluidoManual) motivosFallo.push("Excluido manualmente por Gerencia/Riesgos");

  if (perfilCfg.candados.fstpdCero && moraFstpd > 0) {
    motivosFallo.push(
      `Candado FSTPD incumplido (${moraFstpd} créditos · S/ ${saldoFstpd.toLocaleString()})`
    );
  }
  if (
    perfilCfg.candados.fstpdPctMax != null &&
    fstpdActualPct > perfilCfg.candados.fstpdPctMax
  ) {
    motivosFallo.push(
      `FSTPD agencia (${fstpdActualPct.toFixed(2)}%) > ${perfilCfg.candados.fstpdPctMax}%`
    );
  }
  if (perfilCfg.candados.mora1DiaMax != null && mora1Dia > perfilCfg.candados.mora1DiaMax) {
    motivosFallo.push(
      `Mora 1 día agencia (${mora1Dia.toFixed(2)}%) > ${perfilCfg.candados.mora1DiaMax}%`
    );
  }
  if (perfilCfg.candados.moraPiso0Max != null && moraPiso0 > perfilCfg.candados.moraPiso0Max) {
    motivosFallo.push(
      `Mora piso 0 agencia (${moraPiso0.toFixed(2)}%) > ${perfilCfg.candados.moraPiso0Max}%`
    );
  }
  if (perfilCfg.candados.moraVencidaMax != null && moraVencida > perfilCfg.candados.moraVencidaMax) {
    motivosFallo.push(
      `Mora vencida agencia (${moraVencida.toFixed(2)}%) > ${perfilCfg.candados.moraVencidaMax}%`
    );
  }
  if (
    perfilCfg.candados.cumplimientoOpMinPct != null &&
    cumplOpPct < perfilCfg.candados.cumplimientoOpMinPct
  ) {
    motivosFallo.push(
      `Cumplimiento Op. (${cumplOpPct}%) < ${perfilCfg.candados.cumplimientoOpMinPct}%`
    );
  }
  if (perfilCfg.candados.crecimientoMin != null && crecimientoNeto < perfilCfg.candados.crecimientoMin) {
    motivosFallo.push(
      `Crecimiento neto (S/ ${crecimientoNeto.toLocaleString()}) < S/ ${perfilCfg.candados.crecimientoMin.toLocaleString()}`
    );
  }
  if (perfilCfg.candados.miCumpaPorAsesorMin != null) {
    const reqSegurosAgencia = nAsesores * Number(perfilCfg.candados.miCumpaPorAsesorMin);
    if (miCumpaTotal < reqSegurosAgencia) {
      motivosFallo.push(
        `Mi Cumpa agencia (${miCumpaTotal}) < ${reqSegurosAgencia} seguros (${nAsesores} asesores × ${perfilCfg.candados.miCumpaPorAsesorMin})`
      );
    }
  }
  if (perfilCfg.candados.miCumpaMinPct != null && miCumpaPct < perfilCfg.candados.miCumpaMinPct) {
    motivosFallo.push(`Mi Cumpa agencia (${miCumpaPct}%) < ${perfilCfg.candados.miCumpaMinPct}%`);
  }

  const cumpleCandados = motivosFallo.length === 0;
  let bonoBase = 0;
  let bonoCrecPct = 0;
  let multCrecimiento = 1;
  let multOperaciones = 1;
  let multSocios = 1;
  let multMoraPiso0 = 1;
  let multMoraVencida = 1;
  let multMiCumpa = 1;
  let bonoAdicionalMiCumpa = 0;
  let bonoVariable = 0;

  if (cumpleCandados) {
    if (esDigital && perfilCfg.modoFormulaAdmin === "FIJO_CANDADO_DIGITAL") {
      bonoBase = Number(perfilCfg.bonoFijoDigitalAdmin ?? 1000);
      bonoVariable = bonoBase;
    } else if (esDigital) {
      bonoBase = evalTramoAscendente(crecimientoNeto, perfilCfg.tramosBase, 1);
      multOperaciones = evalTramoAscendente(
        operaciones,
        perfilCfg.multiplicadores.operaciones,
        factorOp
      );
      const tramosMcDigital = perfilCfg.multiplicadores.miCumpa || [
        { min: 0, valor: 0.7 },
        { min: 70, valor: 0.8 },
        { min: 80, valor: 0.9 },
        { min: 90, valor: 1.0 },
        { min: 100, valor: 1.05 },
        { min: 100.01, valor: 1.2 },
      ];
      multMiCumpa = evalTramoAscendente(miCumpaPct, tramosMcDigital, 1);
      bonoVariable = Math.round(bonoBase * multOperaciones * multMiCumpa * 100) / 100;
    } else if (perfilCfg.modoFormulaAdmin === "ADITIVO_CN_PCT") {
      bonoBase = evalTramoAscendente(cumplOpPct, perfilCfg.tramosBase, factorOp);
      bonoCrecPct = evalTramoAscendente(
        cumplCrecPct,
        perfilCfg.tramosCrecimientoPct || [],
        1
      );
      multMoraPiso0 = evalTramoMora(moraPiso0, perfilCfg.multiplicadores.moraPiso0);
      multMoraVencida = evalTramoMora(moraVencida, perfilCfg.multiplicadores.moraVencida);
      bonoAdicionalMiCumpa = evalTramoAscendente(miCumpaPct, perfilCfg.adicionalMiCumpa, 1);

      bonoVariable =
        Math.round(
          ((bonoBase + bonoCrecPct) * multMoraPiso0 * multMoraVencida + bonoAdicionalMiCumpa) *
            100
        ) / 100;
    } else {
      bonoBase = evalTramoAscendente(cumplOpPct, perfilCfg.tramosBase, factorOp);
      multCrecimiento = evalTramoAscendente(
        crecimientoNeto,
        perfilCfg.multiplicadores.crecimientoNeto,
        1
      );
      multMoraPiso0 = evalTramoMora(moraPiso0, perfilCfg.multiplicadores.moraPiso0);
      multMoraVencida = evalTramoMora(moraVencida, perfilCfg.multiplicadores.moraVencida);
      multSocios = evalTramoAscendente(
        promedioSociosPorAsesor,
        perfilCfg.multiplicadores.sociosCrecimiento,
        1
      );
      bonoAdicionalMiCumpa = evalTramoAscendente(miCumpaPct, perfilCfg.adicionalMiCumpa, 1);

      bonoVariable =
        Math.round(
          (bonoBase * multCrecimiento * multMoraPiso0 * multMoraVencida * multSocios +
            bonoAdicionalMiCumpa) *
            100
        ) / 100;
    }
  }

  let bonoCalidad = 0;
  let nivelCalidad = "No aplica";
  if (!esDigital && perfilCfg.calidadCartera?.activo && sinSanciones && !ov.excluidoManual) {
    const cc = perfilCfg.calidadCartera;
    const cumpleCondiciones =
      cumplOpPct >= (cc.cumplOpMinPct ?? 75) &&
      cumplCrecPct >= (cc.cumplCrecMinPct ?? 30) &&
      miCumpaPct >= (cc.miCumpaMinPct ?? 60);

    if (cumpleCondiciones) {
      const nivelesOrdenados = [...cc.niveles].sort((a, b) => b.bono - a.bono);
      for (const nv of nivelesOrdenados) {
        if (moraPiso0 <= nv.moraPiso0Max && moraDeficiente <= nv.moraDeficienteMax) {
          bonoCalidad = nv.bono;
          nivelCalidad = nv.nivel;
          break;
        }
      }
    }
  }

  const modoCalidad: "MAX" | "SUMA" = perfilCfg.modoBonoCalidad || "SUMA";
  const bonoTotal =
    modoCalidad === "MAX"
      ? Math.round(Math.max(bonoVariable, bonoCalidad) * 100) / 100
      : Math.round((bonoVariable + bonoCalidad) * 100) / 100;

  return {
    id: key,
    nombre: adminRow.NombreAdministrador,
    celular: adminRow.Celular || "",
    idAgencia,
    agencia: getNombreAgenciaOficial(idAgencia, adminRow.Agencia),
    grupoAgencia: esDigital ? "DIGITAL" : "CONSOLIDADA",
    nAsesores,
    primerMes,
    sinSanciones,
    metricas: {
      operaciones,
      metaOperaciones,
      cumplOpPct,
      crecimientoNeto,
      metaCrecimiento,
      cumplCrecPct,
      promedioSociosPorAsesor,
      miCumpaTotal,
      metaMiCumpa,
      miCumpaPct,
      mora1Dia: Math.round(mora1Dia * 100) / 100,
      moraPiso0: Math.round(moraPiso0 * 100) / 100,
      moraVencida: Math.round(moraVencida * 100) / 100,
      moraDeficiente: Math.round(moraDeficiente * 100) / 100,
      moraFstpd,
      saldoFstpd,
      fstpdActualPct: Math.round(fstpdActualPct * 100) / 100,
      carteraTotal,
    },
    cumpleCandados,
    motivosFallo,
    detalleCalculo: {
      bonoBase,
      bonoCrecPct,
      multCrecimiento,
      multOperaciones,
      multSocios,
      multMoraPiso0,
      multMoraVencida,
      multMiCumpa,
      bonoAdicionalMiCumpa,
      bonoVariable,
      bonoCalidad,
      nivelCalidad,
      comisionMiCumpa: 0,
      modoCalidad,
    },
    bonoTotal,
  };
}

function evaluarNormalizacion(row: any, cfg: ConfigBonosPeriodo) {
  const id = String(row.IdSAsesor || "").trim().toUpperCase();
  const ov = cfg.overridesPorId?.[id] || {};
  const normCfg = cfg.normalizacion || buildDefaultConfigBonos().normalizacion;

  const provReq = Number(row.ProvRequerida || 0);
  const provConst = Number(row.ProvConstituida || 0);
  const excesoDeficit =
    ov.excesoDeficitOverride != null
      ? Number(ov.excesoDeficitOverride)
      : Number(row.ExcesoDeficit || 0);

  const motivosFallo: string[] = [];
  if (!normCfg.activo) motivosFallo.push("Esquema Normalización desactivado");
  if (row.activo === false) motivosFallo.push("Gestor inactivo en el periodo");
  if (ov.excluidoManual) motivosFallo.push("Excluido manualmente por Gerencia/Riesgos");

  let bonoTotal = 0;
  if (motivosFallo.length === 0) {
    const tramos = [...(normCfg.tramosExcesoDeficit || [])].sort(
      (a, b) => (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY)
    );
    for (const t of tramos) {
      const minV = t.min ?? Number.NEGATIVE_INFINITY;
      const maxV = t.max ?? Number.POSITIVE_INFINITY;
      if (excesoDeficit >= minV && excesoDeficit <= maxV) {
        bonoTotal = Number(t.valor || 0);
        break;
      }
    }
    if (bonoTotal <= 0) {
      motivosFallo.push(`Exceso/Déficit (S/ ${excesoDeficit.toLocaleString()}) fuera de tramo`);
    }
  }

  const codAg = String(row.IdAgencia || "98").padStart(2, "0");

  return {
    id,
    nombre: row.NombreAsesor,
    idAgencia: codAg,
    agencia: getNombreAgenciaOficial(codAg, "Normalización"),
    grupoAgencia: "NORMALIZACION",
    cargo: row.Cargo || "NORMALIZACIÓN",
    metricas: {
      carteraActual: Number(row.CarteraActual || 0),
      provReq,
      provConst,
      excesoDeficit,
    },
    cumpleCandados: bonoTotal > 0,
    motivosFallo,
    detalleCalculo: {
      bonoBase: bonoTotal,
      bonoVariable: bonoTotal,
      bonoCalidad: 0,
      comisionMiCumpa: 0,
    },
    bonoTotal: Math.round(bonoTotal * 100) / 100,
  };
}

// 1. PRIMERO: ruta específica /reporte-final
router.get(
  [
    "/:periodo/reporte-final",
    "/bonos/:periodo/reporte-final",
    "/api/bonos/:periodo/reporte-final",
  ],
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      if (!/^\d{6}$/.test(periodo)) {
        return res.status(400).json({ ok: false, message: "Periodo inválido (use YYYYMM)." });
      }

      const result = await pool
        .request()
        .input("Periodo", sql.VarChar(6), periodo)
        .query(`
          SET NOCOUNT ON;
          SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

          ;WITH FlowMes AS (
            SELECT
              UPPER(LTRIM(RTRIM(IdSAsesor))) AS IdSAsesor,
              SUM(ISNULL(ColocacionNumReal, 0)) AS NOperaciones,
              SUM(ISNULL(ColocacionMontoReal, 0)) AS MontoColocacion,
              SUM(ISNULL(RepagoReal, 0)) AS CapitalRepagado
            FROM [DWH_Gestion_Cartera].[dbo].[fct_flow] WITH (NOLOCK)
            WHERE RTRIM(LTRIM(Periodo)) = @Periodo
            GROUP BY UPPER(LTRIM(RTRIM(IdSAsesor)))
          )
          SELECT
            S.IdSAgencia AS idAgencia,
            UPPER(COALESCE(NULLIF(S.Agencia, ''), 'AGENCIA ' + S.IdSAgencia)) AS agencia,
            UPPER(LTRIM(RTRIM(S.IdSAsesor))) AS idSAsesor,
            UPPER(COALESCE(NULLIF(LTRIM(RTRIM(S.AsesorNombresApellidos)), ''), LTRIM(RTRIM(S.IdSAsesor)))) AS asesor,
            UPPER(ISNULL(S.Cargo, '')) AS cargo,
            (ISNULL(F.MontoColocacion, 0) - ISNULL(F.CapitalRepagado, 0)) AS crecimiento,
            ((ISNULL(F.MontoColocacion, 0) - ISNULL(F.CapitalRepagado, 0)) - CASE WHEN @Periodo >= '202612' THEN CASE WHEN RIGHT('00' + LTRIM(RTRIM(ISNULL(S.IdSAgencia, ''))), 2) IN ('10', '11', '12', '13') THEN 0 ELSE ISNULL(S.Mora31, 0) END ELSE ISNULL(S.Mora150, 0) END) AS crecimientoNeto,
            ROUND(ISNULL(S.TEA, 0), 2) AS tea,
            ISNULL(F.NOperaciones, 0) AS nOperaciones,
            ISNULL(F.MontoColocacion, 0) AS montoColocacion,
            ISNULL(S.Cartera, 0) AS cartera,
            ISNULL(S.Mora9, 0) AS mora3d,
            ISNULL(S.Mora31, 0) AS mora31d,
            ISNULL(F.CapitalRepagado, 0) AS capitalRepagado,
            ISNULL(S.CreditosActivos, 0) AS sociosActivos,
            ISNULL(S.NSociosMora30, 0) AS nSociosMora30d,
            ISNULL(S.Varios, 0) AS varios,
            ROUND(ISNULL(F.MontoColocacion, 0) * ROUND(ISNULL(S.TEA, 0), 2), 2) AS mcTea,
            ISNULL(S.Ingresos, 0) AS ingresos,
            ISNULL(S.CarteraActualAnio, 0) AS carteraActualAnio,
            ISNULL(S.M30ActualAnio, 0) AS m30ActualAnio,
            ISNULL(S.SaldoFSTPD, 0) AS fstpdActualAnio,
            ISNULL(S.CarteraOrigen, 0) AS carteraOrigen,
            ISNULL(S.M30Origen, 0) AS m30Origen,
            ISNULL(S.SaldoFSTPD_Origen, 0) AS fstpdOrigen,
            ISNULL(S.ProvRequerida, 0) AS provReq,
            ISNULL(S.ProvConstituida, 0) AS provConst,
            ISNULL(S.ExcesoDeficit, 0) AS excesoDeficit,
            ISNULL(S.MiCumpa, 0) AS miCumpa
          FROM [DWH_Gestion_Cartera].[dbo].[vw_fct_stock_completo] S
          LEFT JOIN FlowMes F
            ON F.IdSAsesor = UPPER(LTRIM(RTRIM(S.IdSAsesor)))
          WHERE S.Periodo = @Periodo
          ORDER BY S.IdSAgencia, asesor;
        `);

      const rawRows = result.recordset || [];
      const enriquecerFila = (r: any) => {
        const cartera = Number(r.cartera || 0);
        const nOp = Number(r.nOperaciones || 0);
        const mCol = Number(r.montoColocacion || 0);
        const mcTea = Number(r.mcTea || 0);
        const ingresos = Number(r.ingresos || 0);
        const varios = Number(r.varios || 0);
        const cAct = Number(r.carteraActualAnio || 0);
        const cOri = Number(r.carteraOrigen || 0);

        return {
          ...r,
          tea: mCol > 0 ? Math.round((mcTea / mCol) * 100) / 100 : Number(r.tea || 0),
          rentabilidad: cartera > 0 ? (ingresos * 12) / cartera : null,
          duracion: nOp > 0 ? varios / nOp / 5 : null,
          mora3dPct: cartera > 0 ? Number(r.mora3d || 0) / cartera : null,
          mora31dPct: cartera > 0 ? Number(r.mora31d || 0) / cartera : null,
          m30ActualAnioPct: cAct > 0 ? Number(r.m30ActualAnio || 0) / cAct : null,
          fstpdActualAnioPct: cAct > 0 ? Number(r.fstpdActualAnio || 0) / cAct : null,
          m30OrigenPct: cOri > 0 ? Number(r.m30Origen || 0) / cOri : null,
          fstpdOrigenPct: cOri > 0 ? Number(r.fstpdOrigen || 0) / cOri : null,
        };
      };

      const sumarBloque = (labelAgencia: string, idAgencia: string, items: any[]) => {
        const sum = (k: string) =>
          Math.round(items.reduce((acc, x) => acc + Number(x[k] || 0), 0) * 100) / 100;
        return enriquecerFila({
          esSubtotal: true,
          idAgencia,
          agencia: labelAgencia,
          asesor: "",
          crecimiento: sum("crecimiento"),
          crecimientoNeto: sum("crecimientoNeto"),
          nOperaciones: sum("nOperaciones"),
          montoColocacion: sum("montoColocacion"),
          cartera: sum("cartera"),
          mora3d: sum("mora3d"),
          mora31d: sum("mora31d"),
          capitalRepagado: sum("capitalRepagado"),
          sociosActivos: sum("sociosActivos"),
          nSociosMora30d: sum("nSociosMora30d"),
          varios: sum("varios"),
          mcTea: sum("mcTea"),
          ingresos: sum("ingresos"),
          carteraActualAnio: sum("carteraActualAnio"),
          m30ActualAnio: sum("m30ActualAnio"),
          fstpdActualAnio: sum("fstpdActualAnio"),
          carteraOrigen: sum("carteraOrigen"),
          m30Origen: sum("m30Origen"),
          fstpdOrigen: sum("fstpdOrigen"),
          provReq: sum("provReq"),
          provConst: sum("provConst"),
          excesoDeficit: sum("excesoDeficit"),
          miCumpa: sum("miCumpa"),
        });
      };

      const comerciales = rawRows.filter(
        (r: any) =>
          !String(r.cargo || "").includes("RECUPER") &&
          !String(r.cargo || "").includes("NORMALIZ") &&
          String(r.idAgencia || "") !== "98"
      );
      const especiales = rawRows.filter(
        (r: any) =>
          String(r.cargo || "").includes("RECUPER") ||
          String(r.cargo || "").includes("NORMALIZ") ||
          String(r.idAgencia || "") === "98"
      );

      const agenciasMap = new Map<string, { idAgencia: string; nombre: string; rows: any[] }>();
      for (const r of comerciales) {
        const cod = String(r.idAgencia || "01").padStart(2, "0");
        const nom = getNombreAgenciaOficial(cod, r.agencia).toUpperCase();
        if (!agenciasMap.has(cod)) {
          agenciasMap.set(cod, { idAgencia: cod, nombre: nom, rows: [] });
        }
        agenciasMap.get(cod)!.rows.push(enriquecerFila({ ...r, agencia: nom, esSubtotal: false }));
      }

      const filasFinales: any[] = [];
      const subtotalesComerciales: any[] = [];

      for (const [, grp] of Array.from(agenciasMap.entries()).sort((a, b) =>
        a[0].localeCompare(b[0])
      )) {
        const sub = sumarBloque(grp.nombre, grp.idAgencia, grp.rows);
        subtotalesComerciales.push(sub);
        filasFinales.push(sub, ...grp.rows);
      }

      if (subtotalesComerciales.length > 0) {
        filasFinales.push(sumarBloque("DILE COMERCIAL", "90", subtotalesComerciales));
      }

      if (especiales.length > 0) {
        const espEnriq = especiales.map((r: any) =>
          enriquecerFila({ ...r, agencia: "RECUPERACIONES / NORM.", esSubtotal: false })
        );
        filasFinales.push(sumarBloque("RECUPERACIONES / NORMALIZACIÓN", "98", espEnriq), ...espEnriq);
      }

      const allEnriq = rawRows.map(enriquecerFila);
      if (allEnriq.length > 0) {
        filasFinales.push(sumarBloque("DILE CONSOLIDADO", "99", allEnriq));
      }

      return res.json({
        ok: true,
        periodo,
        rows: filasFinales,
      });
    } catch (err: any) {
      console.error("Error GET /api/bonos/:periodo/reporte-final:", err);
      return res
        .status(500)
        .json({ ok: false, message: err.message || "Error al generar Reporte Final" });
    }
  }
);

// 2. Búsqueda instantánea de un gestor por IdSAsesor en el periodo
router.get(
  [
    "/:periodo/buscar-gestor/:idAsesor",
    "/bonos/:periodo/buscar-gestor/:idAsesor",
    "/api/bonos/:periodo/buscar-gestor/:idAsesor",
  ],
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      const idAsesor = String(req.params.idAsesor || "").trim().toUpperCase();

      if (!/^\d{6}$/.test(periodo) || !idAsesor) {
        return res.status(400).json({ ok: false, message: "Periodo o IdSAsesor inválido." });
      }

      const result = await pool
        .request()
        .input("Periodo", sql.VarChar(6), periodo)
        .input("IdSAsesor", sql.VarChar(30), idAsesor)
        .query(`
          SET NOCOUNT ON;
          SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;

          ;WITH AsesorDim AS (
            SELECT TOP 1
              UPPER(LTRIM(RTRIM(IdSAsesor))) AS IdSAsesor,
              COALESCE(NULLIF(LTRIM(RTRIM(AsesorNombresApellidos)), ''), NULLIF(LTRIM(RTRIM(Asesor)), ''), LTRIM(RTRIM(IdSAsesor))) AS Nombre,
              RIGHT('00' + LTRIM(RTRIM(ISNULL(IdSAgencia, '98'))), 2) AS IdAgencia,
              UPPER(ISNULL(Cargo, '')) AS Cargo
            FROM [DWH_Gestion_Cartera].[dbo].[dim_asesor] WITH (NOLOCK)
            WHERE RTRIM(LTRIM(Periodo)) = @Periodo
              AND UPPER(LTRIM(RTRIM(IdSAsesor))) = @IdSAsesor
          ),
          StockGestor AS (
            SELECT
              SUM(ISNULL(Cartera, 0)) AS CarteraActual,
              SUM(ISNULL(ProvRequerida, 0)) AS ProvRequerida,
              SUM(ISNULL(ProvConstituida, 0)) AS ProvConstituida,
              SUM(ISNULL(ExcesoDeficit, 0)) AS ExcesoDeficit
            FROM [DWH_Gestion_Cartera].[dbo].[vw_fct_stock_completo]
            WHERE RTRIM(LTRIM(Periodo)) = @Periodo
              AND UPPER(LTRIM(RTRIM(IdSAsesor))) = @IdSAsesor
          ),
          TraspGestor AS (
            SELECT
              MAX(UPPER(LTRIM(RTRIM(ISNULL([Analista_Destino], [IdSAsesor_Destino]))))) AS NombreDestino,
              MAX(RIGHT('00' + LTRIM(RTRIM(ISNULL([IdSAgencia], '98'))), 2)) AS IdAgenciaTrasp,
              COUNT(DISTINCT [Cuenta]) AS NroSocios,
              SUM(ISNULL([Saldo_Origen], 0)) AS SaldoTransferido,
              SUM(ISNULL([Saldo_Actual], 0)) AS CarteraTraspaso,
              SUM(ISNULL([Saldo_Origen] - [Saldo_Actual], 0)) AS CapitalRecuperado
            FROM [DWH_Gestion_Cartera].[dbo].[fct_traspasos_recuperacion] WITH (NOLOCK)
            WHERE RTRIM(LTRIM([Periodo])) = @Periodo
              AND UPPER(LTRIM(RTRIM([IdSAsesor_Destino]))) = @IdSAsesor
          )
          SELECT
            @IdSAsesor AS idAsesor,
            COALESCE(NULLIF(AD.Nombre, ''), NULLIF(TG.NombreDestino, ''), '') AS nombre,
            COALESCE(NULLIF(AD.IdAgencia, ''), NULLIF(TG.IdAgenciaTrasp, ''), '98') AS idAgencia,
            ISNULL(AD.Cargo, '') AS cargo,
            CASE WHEN ISNULL(SG.CarteraActual, 0) > 0 THEN SG.CarteraActual ELSE ISNULL(TG.CarteraTraspaso, 0) END AS carteraActual,
            ISNULL(SG.ProvRequerida, 0) AS provReq,
            ISNULL(SG.ProvConstituida, 0) AS provConst,
            ISNULL(SG.ExcesoDeficit, 0) AS excesoDeficit,
            ISNULL(TG.SaldoTransferido, 0) AS saldoTransferido,
            ISNULL(TG.CapitalRecuperado, 0) AS capitalRecuperado,
            ISNULL(TG.NroSocios, 0) AS nroSocios
          FROM (SELECT 1 AS Dummy) D
          LEFT JOIN AsesorDim AD ON 1 = 1
          LEFT JOIN StockGestor SG ON 1 = 1
          LEFT JOIN TraspGestor TG ON 1 = 1;
        `);

      const row = result.recordset?.[0] || null;
      return res.json({
        ok: true,
        encontrado: Boolean(
          row?.nombre ||
            Number(row?.carteraActual || 0) > 0 ||
            Number(row?.saldoTransferido || 0) > 0
        ),
        gestor: row,
      });
    } catch (err: any) {
      console.error("Error GET /api/bonos/:periodo/buscar-gestor/:idAsesor:", err);
      return res.status(500).json({ ok: false, message: err.message });
    }
  }
);

// 3. GET /api/bonos/:periodo?grupo=ALL|CONSOLIDADA|DIGITAL&agencia=01
router.get(
  ["/:periodo", "/bonos/:periodo", "/api/bonos/:periodo"],
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      if (!/^\d{6}$/.test(periodo)) {
        return res.status(400).json({ ok: false, message: "Periodo inválido (use YYYYMM)." });
      }

      const grupoFiltro = String(req.query.grupo || "ALL").toUpperCase();
      const agenciaFiltro = String(req.query.agencia || "").trim().padStart(2, "0");
      const hasAgenciaFiltro = Boolean(req.query.agencia);

      await ensureSchemaBonos();

      const [cfgRes, prevRes, historialRes] = await Promise.all([
        pool
          .request()
          .input("Periodo", sql.VarChar(6), periodo)
          .query(`
            SELECT TOP 1 *
            FROM [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] WITH (NOLOCK)
            WHERE Periodo = @Periodo;
          `),
        pool
          .request()
          .input("Periodo", sql.VarChar(6), periodo)
          .query(`
            SELECT TOP 1 Periodo, Estado, Fecha_Actualizacion
            FROM [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] WITH (NOLOCK)
            WHERE Periodo < @Periodo
            ORDER BY Periodo DESC;
          `),
        pool
          .request()
          .input("Periodo", sql.VarChar(6), periodo)
          .query(`
            SELECT Periodo, Estado
            FROM [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] WITH (NOLOCK)
            WHERE Periodo <> @Periodo
            ORDER BY Periodo DESC;
          `),
      ]);

      const rowCfg = cfgRes.recordset?.[0] || null;
      const periodoAnteriorDisponible = prevRes.recordset?.[0] || null;
      const periodosParaReplicar = historialRes.recordset || [];
      const defaults = buildDefaultConfigBonos();

      if (!rowCfg) {
        return res.json({
          ok: true,
          periodo,
          configurado: false,
          estado: "SIN_CONFIGURAR",
          periodoAnteriorDisponible,
          periodosParaReplicar,
          config: defaults,
          asesores: [],
          administradores: [],
          normalizacion: [],
          recuperadores: [],
          consolidado: [],
          totalPlanilla: 0,
        });
      }

      let config: ConfigBonosPeriodo = defaults;
      try {
        const parsed = JSON.parse(rowCfg.Config_Json);
        config = {
          ...defaults,
          ...parsed,
          consolidadaAsesor: {
            ...defaults.consolidadaAsesor,
            ...(parsed.consolidadaAsesor || {}),
          },
          consolidadaAdmin: {
            ...defaults.consolidadaAdmin,
            ...(parsed.consolidadaAdmin || {}),
          },
          digitalAsesor: {
            ...defaults.digitalAsesor,
            ...(parsed.digitalAsesor || {}),
          },
          digitalAdmin: {
            ...defaults.digitalAdmin,
            ...(parsed.digitalAdmin || {}),
          },
          normalizacion: {
            ...defaults.normalizacion,
            ...(parsed.normalizacion || {}),
            gestoresManuales: Array.isArray(parsed.normalizacion?.gestoresManuales)
              ? parsed.normalizacion.gestoresManuales
              : defaults.normalizacion.gestoresManuales,
            recuperadoresReferencia: Array.isArray(parsed.normalizacion?.recuperadoresReferencia)
              ? parsed.normalizacion.recuperadoresReferencia
              : defaults.normalizacion.recuperadoresReferencia,
          },
          overridesPorId: parsed.overridesPorId || {},
        };
      } catch {
        config = defaults;
      }

      const metricas = await obtenerMetricasPeriodo(periodo, config);

      let asesoresEval: any[] = metricas.asesores.map((a: any) => evaluarAsesor(a, config));
      let adminsEval: any[] = metricas.administradores.map((adm: any) => {
        const asesoresDeSuAgencia = metricas.asesores.filter(
          (a: any) =>
            String(a.IdAgencia || "").padStart(2, "0") ===
            String(adm.IdAgencia || "").padStart(2, "0")
        );
        return evaluarAdministrador(adm, asesoresDeSuAgencia, config);
      });
      let normEval: any[] = metricas.normalizacion.map((n: any) =>
        evaluarNormalizacion(n, config)
      );

      if (grupoFiltro === "CONSOLIDADA" || grupoFiltro === "DIGITAL") {
        asesoresEval = asesoresEval.filter((x: any) => x.grupoAgencia === grupoFiltro);
        adminsEval = adminsEval.filter((x: any) => x.grupoAgencia === grupoFiltro);
        normEval = [];
      }
      if (hasAgenciaFiltro) {
        asesoresEval = asesoresEval.filter((x: any) => x.idAgencia === agenciaFiltro);
        adminsEval = adminsEval.filter((x: any) => x.idAgencia === agenciaFiltro);
        if (agenciaFiltro !== "98") {
          normEval = normEval.filter((x: any) => x.idAgencia === agenciaFiltro);
        }
      }

      const ordenarPorAgencia = (a: any, b: any) => {
        const agCmp = String(a.idAgencia || "99")
          .padStart(2, "0")
          .localeCompare(String(b.idAgencia || "99").padStart(2, "0"));
        if (agCmp !== 0) return agCmp;
        return String(a.nombre || "").localeCompare(String(b.nombre || ""), "es");
      };

      asesoresEval.sort(ordenarPorAgencia);
      adminsEval.sort(ordenarPorAgencia);
      normEval.sort((a, b) => String(a.nombre || "").localeCompare(String(b.nombre || ""), "es"));

      const consolidado = [
        ...asesoresEval
          .filter((a: any) => Number(a.bonoTotal || 0) > 0)
          .map((a: any) => {
            const cod = String(a.idAgencia || "01").padStart(2, "0");
            const nombreAg = getNombreAgenciaOficial(cod, a.agencia);
            return {
              idAgencia: cod,
              agencia: `${cod} - ${nombreAg}`,
              colaborador: a.nombre,
              perfil: a.grupoAgencia === "DIGITAL" ? "ASESOR DIGITAL" : "ASESOR CONSOLIDADA",
              operaciones: a.metricas?.operaciones ?? 0,
              crecimientoNeto: a.metricas?.crecimientoNeto ?? 0,
              mora3dPct: a.metricas?.moraPiso0 ?? 0,
              mora31dPct: a.metricas?.moraVencida ?? 0,
              fstpdPct: a.metricas?.fstpdActualPct ?? 0,
              miCumpa: a.metricas?.miCumpa ?? 0,
              bonoBase: a.detalleCalculo?.bonoBase || 0,
              multCrecimiento: a.detalleCalculo?.multCrecimiento ?? 1,
              multOperaciones: a.detalleCalculo?.multOperaciones ?? 1,
              multMora3d: a.detalleCalculo?.multMoraPiso0 ?? 1,
              multMora31d: a.detalleCalculo?.multMoraVencida ?? 1,
              bonoComercial: a.detalleCalculo?.bonoVariable || 0,
              bonoCalidad: a.detalleCalculo?.bonoCalidad || 0,
              comisionMiCumpa: a.detalleCalculo?.comisionMiCumpa || 0,
              bonoFinal: a.bonoTotal || 0,
            };
          }),
        ...adminsEval
          .filter((a: any) => Number(a.bonoTotal || 0) > 0)
          .map((a: any) => {
            const cod = String(a.idAgencia || "01").padStart(2, "0");
            const nombreAg = getNombreAgenciaOficial(cod, a.agencia);
            return {
              idAgencia: cod,
              agencia: `${cod} - ${nombreAg}`,
              colaborador: a.nombre,
              perfil: a.grupoAgencia === "DIGITAL" ? "ADMIN DIGITAL" : "ADMIN CONSOLIDADA",
              operaciones: a.metricas?.operaciones ?? 0,
              crecimientoNeto: a.metricas?.crecimientoNeto ?? 0,
              mora3dPct: a.metricas?.moraPiso0 ?? 0,
              mora31dPct: a.metricas?.moraVencida ?? 0,
              fstpdPct: a.metricas?.fstpdActualPct ?? 0,
              miCumpa: a.metricas?.miCumpaTotal ?? 0,
              bonoBase: a.detalleCalculo?.bonoBase || 0,
              multCrecimiento: a.detalleCalculo?.multCrecimiento ?? 1,
              multOperaciones: a.detalleCalculo?.multOperaciones ?? 1,
              multMora3d: a.detalleCalculo?.multMoraPiso0 ?? 1,
              multMora31d: a.detalleCalculo?.multMoraVencida ?? 1,
              bonoComercial: a.detalleCalculo?.bonoVariable || 0,
              bonoCalidad: a.detalleCalculo?.bonoCalidad || 0,
              comisionMiCumpa: 0,
              bonoFinal: a.bonoTotal || 0,
            };
          }),
        ...normEval
          .filter((n: any) => Number(n.bonoTotal || 0) > 0)
          .map((n: any) => ({
            idAgencia: "98",
            agencia: "98 - Normalización",
            colaborador: n.nombre,
            perfil: "NORMALIZACIÓN",
            operaciones: 0,
            crecimientoNeto: n.metricas?.excesoDeficit ?? 0,
            mora3dPct: 0,
            mora31dPct: 0,
            fstpdPct: 0,
            miCumpa: 0,
            bonoBase: n.bonoTotal || 0,
            multCrecimiento: 1,
            multOperaciones: 1,
            multMora3d: 1,
            multMora31d: 1,
            bonoComercial: n.bonoTotal || 0,
            bonoCalidad: 0,
            comisionMiCumpa: 0,
            bonoFinal: n.bonoTotal || 0,
          })),
      ].sort((a, b) => {
        const agCmp = String(a.idAgencia || "99").localeCompare(String(b.idAgencia || "99"));
        if (agCmp !== 0) return agCmp;
        if (a.perfil !== b.perfil) {
          return a.perfil.startsWith("ADMIN") ? -1 : 1;
        }
        return String(a.colaborador || "").localeCompare(String(b.colaborador || ""), "es");
      });

      const totalPlanilla =
        Math.round(
          consolidado.reduce((acc, item) => acc + Number(item.bonoFinal || 0), 0) * 100
        ) / 100;

      return res.json({
        ok: true,
        periodo,
        configurado: true,
        estado: rowCfg.Estado,
        periodoOrigen: rowCfg.Periodo_Origen,
        actualizadoPor: rowCfg.Actualizado_Por,
        fechaActualizacion: rowCfg.Fecha_Actualizacion,
        revisadoRiesgosPor: rowCfg.Revisado_Riesgos_Por,
        fechaRevisionRiesgos: rowCfg.Fecha_Revision_Riesgos,
        aprobadoGerenciaPor: rowCfg.Aprobado_Gerencia_Por,
        fechaAprobacion: rowCfg.Fecha_Aprobacion,
        periodoAnteriorDisponible,
        periodosParaReplicar,
        config,
        asesores: asesoresEval,
        administradores: adminsEval,
        normalizacion: normEval,
        recuperadores: metricas.recuperadores || [],
        consolidado,
        totalPlanilla,
      });
    } catch (err: any) {
      console.error("Error GET /api/bonos/:periodo:", err);
      return res.status(500).json({ ok: false, message: err.message || "Error al calcular bonos" });
    }
  }
);

// POST /api/bonos/:periodo/inicializar
router.post(
  ["/:periodo/inicializar", "/bonos/:periodo/inicializar", "/api/bonos/:periodo/inicializar"],
  requireAuth,
  requireScope("GLOBAL"),
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      const {
        modo = "CLONAR_ANTERIOR",
        periodoOrigen: periodoOrigenReq = "",
        usuario: usuarioBody = "Gerencia",
        rol: rolBody = "GERENCIA",
      } = req.body || {};

      const usuario = req.authUser?.razon || req.authUser?.email || usuarioBody;
      const rol = req.authUser?.role || rolBody;

      await ensureSchemaBonos();

      let configJson = JSON.stringify(buildDefaultConfigBonos());
      let periodoOrigen: string | null = null;

      if (modo === "CLONAR_ANTERIOR") {
        const cleanOrigen = String(periodoOrigenReq || "").trim();
        const prevRes = cleanOrigen
          ? await pool
              .request()
              .input("PeriodoOrigen", sql.VarChar(6), cleanOrigen)
              .query(`
                SELECT TOP 1 Periodo, Config_Json
                FROM [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] WITH (NOLOCK)
                WHERE Periodo = @PeriodoOrigen;
              `)
          : await pool
              .request()
              .input("Periodo", sql.VarChar(6), periodo)
              .query(`
                SELECT TOP 1 Periodo, Config_Json
                FROM [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] WITH (NOLOCK)
                WHERE Periodo < @Periodo
                ORDER BY Periodo DESC;
              `);

        if (prevRes.recordset?.[0]) {
          configJson = prevRes.recordset[0].Config_Json;
          periodoOrigen = prevRes.recordset[0].Periodo;
        }
      }

      await pool
        .request()
        .input("Periodo", sql.VarChar(6), periodo)
        .input("ConfigJson", sql.NVarChar(sql.MAX), configJson)
        .input("PeriodoOrigen", sql.VarChar(6), periodoOrigen)
        .input("Usuario", sql.VarChar(150), usuario)
        .input("Rol", sql.VarChar(60), rol)
        .query(`
          MERGE [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] AS T
          USING (SELECT @Periodo AS Periodo) AS S
          ON T.Periodo = S.Periodo
          WHEN MATCHED THEN
            UPDATE SET
              Config_Json = @ConfigJson,
              Periodo_Origen = @PeriodoOrigen,
              Estado = 'BORRADOR',
              Actualizado_Por = @Usuario,
              Usuario_Rol = @Rol,
              Fecha_Actualizacion = GETDATE()
          WHEN NOT MATCHED THEN
            INSERT (Periodo, Estado, Config_Json, Periodo_Origen, Actualizado_Por, Usuario_Rol)
            VALUES (@Periodo, 'BORRADOR', @ConfigJson, @PeriodoOrigen, @Usuario, @Rol);
        `);

      return res.json({ ok: true, periodo, periodoOrigen, estado: "BORRADOR" });
    } catch (err: any) {
      console.error("Error POST /api/bonos/:periodo/inicializar:", err);
      return res.status(500).json({ ok: false, message: err.message });
    }
  }
);

// POST /api/bonos/:periodo/guardar
router.post(
  ["/:periodo/guardar", "/bonos/:periodo/guardar", "/api/bonos/:periodo/guardar"],
  requireAuth,
  requireScope("GLOBAL"),
  async (req: Request, res: Response) => {
    try {
      const periodo = String(req.params.periodo || "").trim();
      const {
        config,
        accionEstado,
        usuario: usuarioBody = "Sistema",
        rol: rolBody = "ADMIN",
      } = req.body || {};

      const usuario = req.authUser?.razon || req.authUser?.email || usuarioBody;
      const rol = req.authUser?.role || rolBody;

      await ensureSchemaBonos();

      const configStr = JSON.stringify(config || buildDefaultConfigBonos());
      let nuevoEstado = "BORRADOR";
      if (accionEstado === "REVISAR_RIESGOS") nuevoEstado = "REVISADO_RIESGOS";
      else if (accionEstado === "PUBLICAR_GERENCIA") nuevoEstado = "PUBLICADO";
      else if (accionEstado === "VOLVER_BORRADOR") nuevoEstado = "BORRADOR";

      await pool
        .request()
        .input("Periodo", sql.VarChar(6), periodo)
        .input("Estado", sql.VarChar(20), nuevoEstado)
        .input("ConfigJson", sql.NVarChar(sql.MAX), configStr)
        .input("Usuario", sql.VarChar(150), usuario)
        .input("Rol", sql.VarChar(60), rol)
        .query(`
          MERGE [DWH_Gestion_Cartera].[dbo].[cfg_bonos_periodo] AS T
          USING (SELECT @Periodo AS Periodo) AS S
          ON T.Periodo = S.Periodo
          WHEN MATCHED THEN
            UPDATE SET
              Config_Json = @ConfigJson,
              Estado = @Estado,
              Actualizado_Por = @Usuario,
              Usuario_Rol = @Rol,
              Fecha_Actualizacion = GETDATE(),
              Revisado_Riesgos_Por = CASE WHEN @Estado = 'REVISADO_RIESGOS' THEN @Usuario ELSE Revisado_Riesgos_Por END,
              Fecha_Revision_Riesgos = CASE WHEN @Estado = 'REVISADO_RIESGOS' THEN GETDATE() ELSE Fecha_Revision_Riesgos END,
              Aprobado_Gerencia_Por = CASE WHEN @Estado = 'PUBLICADO' THEN @Usuario ELSE Aprobado_Gerencia_Por END,
              Fecha_Aprobacion = CASE WHEN @Estado = 'PUBLICADO' THEN GETDATE() ELSE Fecha_Aprobacion END
          WHEN NOT MATCHED THEN
            INSERT (Periodo, Estado, Config_Json, Actualizado_Por, Usuario_Rol)
            VALUES (@Periodo, @Estado, @ConfigJson, @Usuario, @Rol);
        `);

      return res.json({ ok: true, periodo, estado: nuevoEstado });
    } catch (err: any) {
      console.error("Error POST /api/bonos/:periodo/guardar:", err);
      return res.status(500).json({ ok: false, message: err.message });
    }
  }
);

export default router;