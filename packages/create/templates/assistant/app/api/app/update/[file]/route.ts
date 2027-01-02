import { fileOfApp } from "../../../../../lib/app-update.ts";

export const GET = async (_request: Request, { params }: { params: Promise<{ file: string }> }) => fileOfApp((await params).file);
