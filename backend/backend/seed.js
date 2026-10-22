import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
async function main() {
  await prisma.prescription.deleteMany();
  await prisma.patient.deleteMany();
  await prisma.medicine.deleteMany();
  await prisma.user.deleteMany();

  await prisma.user.createMany({
    data: [
      { name: 'Owner Admin', phone: '0780000001', role: 'OWNER' },
      { name: 'Staff Pharmacist', phone: '0780000002', role: 'STAFF' },
      { name: 'Patient Client', phone: '0780000003', role: 'PATIENT' }
    ]
  });

  await prisma.patient.createMany({
    data: [
      { name: 'Jean Paul', phone: '0788111222', age: 34 },
      { name: 'Alice Uwase', phone: '0722333444', age: 28 }
    ]
  });

  await prisma.medicine.createMany({
    data: [
      { name: 'Paracetamol 500mg', stock: 150, price: 500 },
      { name: 'Amoxicillin 250mg', stock: 8, price: 1200 },
      { name: 'Ibuprofen 400mg', stock: 45, price: 800 }
    ]
  });

  const p1 = await prisma.patient.findFirst();
  const m1 = await prisma.medicine.findFirst();
  await prisma.prescription.create({
    data: { patientId: p1.id, medicineId: m1.id, quantity: 2 }
  });
}
main().finally(() => prisma.$disconnect());
