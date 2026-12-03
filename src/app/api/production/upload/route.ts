import { NextRequest, NextResponse } from 'next/server';
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import { boardAccess } from '@/src/lib/boardAccess';

export const dynamic = 'force-dynamic';

// Reference photos and videos for new arrivals and samples. Files go from the
// browser straight to Vercel Blob storage (so a large video never passes
// through this server); this route only hands out a short-lived upload token
// to people who are allowed to plan production.
const enabled = () => Boolean((process.env.BLOB_READ_WRITE_TOKEN || '').trim());

export async function GET() {
  return NextResponse.json({ enabled: enabled() });
}

export async function POST(req: NextRequest) {
  if (!enabled()) return NextResponse.json({ error: 'File storage is not switched on yet' }, { status: 503 });
  let body: HandleUploadBody;
  try { body = await req.json() as HandleUploadBody; } catch { return NextResponse.json({ error: 'Invalid request body' }, { status: 400 }); }
  try {
    const json = await handleUpload({
      body, request: req,
      onBeforeGenerateToken: async () => {
        if (!(await boardAccess()).canPlan) throw new Error('Only the people who plan production can upload files');
        return { allowedContentTypes: ['image/*', 'video/*'], maximumSizeInBytes: 300 * 1024 * 1024, addRandomSuffix: true };
      },
    });
    return NextResponse.json(json);
  } catch (err) {
    return NextResponse.json({ error: String(err instanceof Error ? err.message : err) }, { status: 400 });
  }
}
