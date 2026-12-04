// D:\Proyectos\power-bi-web_backend\src\middlewares\auth.ts
import crypto from "crypto";
import type { Request, Response, NextFunction } from "express";

export type AuthScope = "GLOBAL" | "AGENCIA" | "ASESOR" | "BASIC";

export interface AuthUser {
  idUser: string;
  dni: string;
  email: string;
  razon: string;
  role: string;
  cargo: string;
  scope: AuthScope;
  idAge: string;
  idAna: string;
  permissions: string[];
  rawPayload: Record<string, any>;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
    }
  }
}

const GLOBAL_ROLES = new Set([
  "SUPER_ADMIN",
  "GERENTE_GENERAL",
  "JEFE_OPERACIONES",
  "JEFE_RECUPERACIONES",
  "JEFE_DE_RIESGOS",
  "JEFE_RIESGOS",
  "JEFE_COMERCIAL",
  "JEFE_CONTABILIDAD",
  "GERENCIA",
]);

const AGENCIA_ROLES = new Set([
  "ADMINISTRADOR",
  "ADMINISTRADOR_AGENCIA",
  "ADMIN_AGENCIA",
]);

const ASESOR_ROLES = new Set([
  "ANALISTA_CREDITOS_I",
  "ANALISTA_DE_CREDITOS_I",
  "ANALISTA_CREDITOS_PAGO_DIARIO",
  "RECUPERADOR",
  "RECAUDADOR",
  "CAJERO",
  "MI_CUMPA",
]);

const HASH_BY_ALG: Record<string, string> = {
  HS256: "sha256",
  HS384: "sha384",
  HS512: "sha512",
};

function normalizeKey(value: unknown): string {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "_");
}

function resolveScope(roleNorm: string, cargoNorm: string): AuthScope {
  if (GLOBAL_ROLES.has(roleNorm) || GLOBAL_ROLES.has(cargoNorm)) return "GLOBAL";
  if (
    AGENCIA_ROLES.has(roleNorm) ||
    AGENCIA_ROLES.has(cargoNorm) ||
    cargoNorm.includes("ADMINISTRADOR")
  ) {
    return "AGENCIA";
  }
  if (
    ASESOR_ROLES.has(roleNorm) ||
    ASESOR_ROLES.has(cargoNorm) ||
    cargoNorm.includes("ANALISTA") ||
    cargoNorm.includes("RECUPER")
  ) {
    return "ASESOR";
  }
  return "BASIC";
}

function verifyJwtToken(token: string, secret: string): Record<string, any> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Formato de token JWT inválido.");
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  let header: any;
  let payload: any;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    throw new Error("No se pudo decodificar el token JWT.");
  }

  const alg = String(header?.alg || "").toUpperCase();
  const hashAlg = HASH_BY_ALG[alg];
  if (!hashAlg) {
    throw new Error(`Algoritmo JWT no soportado: ${alg || "desconocido"}.`);
  }

  const expectedSig = crypto
    .createHmac(hashAlg, secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  const actualSig = Buffer.from(signatureB64, "base64url");

  if (
    actualSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(actualSig, expectedSig)
  ) {
    throw new Error("Firma JWT inválida.");
  }

  if (typeof payload?.exp === "number" && payload.exp * 1000 < Date.now()) {
    throw new Error("Token expirado.");
  }

  return payload;
}

export function isAuthEnforceEnabled(): boolean {
  return String(process.env.AUTH_ENFORCE ?? "true").trim().toLowerCase() !== "false";
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const enforce = isAuthEnforceEnabled();
  const secret = String(process.env.JWT_SECRET || "").trim();

  if (!secret) {
    console.error("[AUTH] Falta JWT_SECRET en .env de power-bi-web_backend.");
    if (enforce) {
      res.status(500).json({
        ok: false,
        message: "Configuración de seguridad incompleta en el servidor (JWT_SECRET).",
      });
      return;
    }
    next();
    return;
  }

  const authHeader = String(req.headers.authorization || "").trim();
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();

  if (!token) {
    if (!enforce) {
      console.warn(`[AUTH-AUDIT] Sin token en ${req.method} ${req.originalUrl}`);
      next();
      return;
    }
    res.status(401).json({
      ok: false,
      message: "Sesión requerida. Inicia sesión para realizar esta operación.",
    });
    return;
  }

  try {
    const payload = verifyJwtToken(token, secret);
    const roleNorm = normalizeKey(payload.role || payload.rol);
    const cargoNorm = normalizeKey(payload.cargo);
    const scope = resolveScope(roleNorm, cargoNorm);

    const permsSet = new Set<string>();
    for (const src of [payload.permissions, payload.extraPermissions]) {
      if (Array.isArray(src)) {
        src.forEach((p) => {
          if (typeof p === "string" && p.trim()) permsSet.add(p.trim());
        });
      }
    }

    const rawAge = payload.id_age ?? payload.idAgencia ?? "";

    req.authUser = {
      idUser: String(payload.cod_user || payload.user || payload.sub || payload.id || "").trim(),
      dni: String(payload.dni || "").trim(),
      email: String(payload.email || "").trim(),
      razon: String(payload.razon || payload.nombre || "").trim(),
      role: roleNorm || cargoNorm || "BASIC_USER",
      cargo: String(payload.cargo || "").trim(),
      scope,
      idAge: rawAge !== "" && rawAge != null ? String(rawAge).trim().padStart(2, "0") : "",
      idAna: String(payload.id_ana || "").trim(),
      permissions: Array.from(permsSet),
      rawPayload: payload,
    };

    if (!enforce) {
      console.info(
        `[AUTH-AUDIT] OK ${req.method} ${req.originalUrl} -> user=${req.authUser.idUser || req.authUser.email} role=${req.authUser.role} cargo="${req.authUser.cargo}" scope=${req.authUser.scope} idAge=${req.authUser.idAge || "-"} claims=[${Object.keys(payload).join(",")}]`
      );
    }

    next();
  } catch (err: any) {
    const reason = err?.message || "Token inválido.";
    if (!enforce) {
      console.warn(`[AUTH-AUDIT] Token rechazado en ${req.method} ${req.originalUrl}: ${reason}`);
      next();
      return;
    }
    res.status(401).json({
      ok: false,
      message: `No autorizado: ${reason}`,
    });
  }
}

export function requireScope(...allowedScopes: AuthScope[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const enforce = isAuthEnforceEnabled();
    const user = req.authUser;

    if (!user) {
      if (!enforce) {
        next();
        return;
      }
      res.status(401).json({ ok: false, message: "Sesión no verificada." });
      return;
    }

    if (allowedScopes.includes(user.scope)) {
      next();
      return;
    }

    if (!enforce) {
      console.warn(
        `[AUTH-AUDIT] Scope insuficiente en ${req.method} ${req.originalUrl}: tiene=${user.scope}, requiere=${allowedScopes.join("|")}`
      );
      next();
      return;
    }

    res.status(403).json({
      ok: false,
      message: "No tienes permisos suficientes para ejecutar esta acción.",
    });
  };
}