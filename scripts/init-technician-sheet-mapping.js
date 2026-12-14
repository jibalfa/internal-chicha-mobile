/**
 * Skrip idempoten untuk inisialisasi mapping kolom Google Sheet dan multi-tarif teknisi awal:
 * - BG ANTO  -> sheetColumnLabel: "ANTO"
 * - PAK NAS  -> sheetColumnLabel: "ANAS"
 * - BG DEBI  -> sheetColumnLabel: "DEBI"
 * - IRWAN    -> sheetColumnLabel: "IWAN"
 * - DA AN    -> sheetColumnLabel: null (dikecualikan dari sync Google Sheet)
 * - RAPI     -> hasServiceTypes: true (Perbaikan 50% -> "RAPI (Perbaikan)", Penggantian 30% -> "RAPI (Penggantian)")
 */

const fs = require("fs");
const path = require("path");
const { PrismaClient } = require("@prisma/client");

const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, "utf8");
  for (const rawLine of envContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

const prisma = new PrismaClient();

async function main() {
  const technicians = await prisma.technician.findMany();
  console.log(`Ditemukan ${technicians.length} teknisi di database.`);

  const singleMappings = {
    "BG ANTO": "ANTO",
    "ANTO": "ANTO",
    "PAK NAS": "ANAS",
    "ANAS": "ANAS",
    "BG DEBI": "DEBI",
    "DEBI": "DEBI",
    "IRWAN": "IWAN",
    "IWAN": "IWAN",
    "DA AN": null,
  };

  for (const tech of technicians) {
    const upperName = tech.name.trim().toUpperCase();

    if (upperName === "RAPI") {
      await prisma.technician.update({
        where: { id: tech.id },
        data: {
          hasServiceTypes: true,
          sheetColumnLabel: null,
        },
      });

      const rapiTypes = [
        {
          name: "Perbaikan",
          percentage: 50,
          sheetColumnLabel: "RAPI (Perbaikan)",
          sortOrder: 1,
          isDefault: true,
          isActive: true,
        },
        {
          name: "Penggantian",
          percentage: 30,
          sheetColumnLabel: "RAPI (Penggantian)",
          sortOrder: 2,
          isDefault: false,
          isActive: true,
        },
      ];

      for (const st of rapiTypes) {
        await prisma.technicianServiceType.upsert({
          where: {
            technicianId_name: {
              technicianId: tech.id,
              name: st.name,
            },
          },
          update: {
            percentage: st.percentage,
            sheetColumnLabel: st.sheetColumnLabel,
            sortOrder: st.sortOrder,
            isDefault: st.isDefault,
            isActive: st.isActive,
          },
          create: {
            technicianId: tech.id,
            ...st,
          },
        });
      }
      console.log(`✅ Updated ${tech.name} -> hasServiceTypes=true (Perbaikan 50%, Penggantian 30%)`);
      continue;
    }

    if (upperName in singleMappings) {
      const label = singleMappings[upperName];
      await prisma.technician.update({
        where: { id: tech.id },
        data: {
          hasServiceTypes: false,
          sheetColumnLabel: label,
        },
      });
      console.log(`✅ Updated ${tech.name} -> sheetColumnLabel=${label === null ? "null (excluded)" : `"${label}"`}`);
    }
  }

  console.log("🎉 Mapping awal teknisi & jenis servis selesai.");
}

main()
  .catch((err) => {
    console.error("❌ Error mapping:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
