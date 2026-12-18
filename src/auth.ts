import type { NextFunction, Request, Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Resume un texto con SHA-256 para comparar claves de distinto largo en tiempo constante.
 * @param value Texto de entrada.
 * @returns Resumen de 32 bytes.
 */
function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Lee la clave enviada por el cliente.
 * `X-API-Key` tiene prioridad: en un Cloud Run privado, `Authorization` lleva el token de IAM.
 * @param req Petición HTTP.
 * @returns Clave recibida o undefined si no viene ninguna.
 */
function readApiKey(req: Request): string | undefined {
  const header = req.get("x-api-key")?.trim();
  if (header) {
    return header;
  }
  return /^Bearer\s+(\S+)$/i.exec(req.get("authorization")?.trim() ?? "")?.[1];
}

/**
 * Crea el middleware que rechaza las peticiones sin la clave correcta.
 * La clave no se acepta en la URL, porque quedaría en los logs.
 * @param apiKey Clave configurada en `MCP_API_KEY`.
 * @returns Middleware de Express.
 */
export function requireApiKey(apiKey: string) {
  const expected = digest(apiKey);
  return (req: Request, res: Response, next: NextFunction): void => {
    const received = readApiKey(req);
    if (received === undefined || !timingSafeEqual(digest(received), expected)) {
      res.status(401).send("No autorizado.");
      return;
    }
    next();
  };
}
