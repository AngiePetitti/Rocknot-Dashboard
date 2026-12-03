import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions, authConfigured } from '@/src/lib/auth';
import { getClient } from '@/src/lib/client';
import { getFactoryToken } from '@/src/lib/factoryLink';
import FactoryContent from '@/src/app/factory/[token]/FactoryContent';
import ProductionContent from './ProductionContent';

export const dynamic = 'force-dynamic';

export default async function ProductionPage() {
  // Switched on per client; every other deployment has no such page.
  const client = getClient();
  if (!client.inventory.productionBoard) notFound();
  // A factory login gets the factory's own view (approved orders to start,
  // update and ship) and none of the team's stock, sales or approval steps.
  if (authConfigured()) {
    const session = await getServerSession(authOptions);
    if (session?.user?.role === 'factory') {
      const token = await getFactoryToken(true);
      if (!token) notFound();
      return <FactoryContent token={token} brand={client.name} />;
    }
  }
  return (
    <Suspense fallback={<div className="p-6 text-gray-400">Loading...</div>}>
      <ProductionContent />
    </Suspense>
  );
}
