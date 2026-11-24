import { dispatch } from "@/server/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type P = { params: Promise<{ path: string[] }> };
const handle = async (req: Request, { params }: P) => dispatch(req, (await params).path);
export { handle as GET, handle as POST, handle as PATCH, handle as DELETE };
