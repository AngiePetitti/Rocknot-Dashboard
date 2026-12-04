import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions, authConfigured } from '@/src/lib/auth';
import { getClient } from '@/src/lib/client';
import ProductionContent from './ProductionContent';

export const dynamic = 'force-dynamic';

export default async function ProductionPage() {
  // Switched on per client; every other deployment has no such page.
  const client = getClient();
  if (!client.inventory.productionBoard) notFound();
  // A factory login sees the whole board (every step) but cannot place or
  // change orders: it only starts, dates and ships them.
  let factory = false;
  if (authConfigured()) {
    const session = await getServerSession(authOptions);
    factory = session?.user?.role === 'factory';
  }
  return (
    <Suspense fallback={<div className="p-6 text-gray-400">Loading...</div>}>
      <ProductionContent factory={factory} />
    </Suspense>
  );
}
