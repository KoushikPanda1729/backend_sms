import { NextFunction, Request, Response } from "express";

// Parents may only READ, and only their own child's records. Everything else is shared reference data.
const OWN = ["/marks", "/fee-records", "/attendance", "/results"]; // forced to ?studentId=<own child>
const SHARED = ["/sections", "/subjects", "/homework", "/notices", "/exam-setups", "/exam-routine", "/teacher-allocations", "/timetable", "/periods", "/exam-grades", "/classes", "/academic-calendar"];

export function parentGuard(req: Request, res: Response, next: NextFunction) {
  if (req.auth?.role !== "PARENT") return next();
  const sid = req.auth.studentId;
  const deny = () => res.status(403).json({ error: "Not allowed for a parent login" });
  if (!sid || req.method !== "GET") return deny();
  const path = req.path.replace(/\/+$/, "");
  if (path === `/students/${sid}`) return next();
  if (SHARED.some((p) => path === p || path.startsWith(p + "/"))) return next();
  if (OWN.includes(path)) {
    req.query.studentId = sid;
    delete req.query.withPhoto;
    return next();
  }
  deny();
}
