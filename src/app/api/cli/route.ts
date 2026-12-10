import { NextResponse } from "next/server";
import { objectStorageService } from "@/lib/objectStorage";
import { sessionStore } from "@/lib/redis";
import { APP_CONFIG } from "@/lib/constants";
import { API_GUIDE_TEXT, API_GUIDE_JSON } from "@/lib/apiGuide";
import { customAlphabet } from "nanoid";

// 6-character unambiguous alphanumeric code (no 0/O, 1/I)
const generateTransferId = customAlphabet("23456789ABCDEFGHJKLMNPQRSTUVWXYZ", 6);

// Optional user-chosen code, matched case-insensitively
const CUSTOM_CODE_PATTERN = /^[A-Za-z0-9_-]{4,32}$/;

export async function GET(req: Request) {
  const accept = req.headers.get("accept") || "";
  if (accept.includes("application/json")) {
    return NextResponse.json(API_GUIDE_JSON);
  }
  return new NextResponse(API_GUIDE_TEXT, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}

export async function POST(req: Request) {
  let reservedKey: string | null = null;
  try {
    const contentTypeHeader = req.headers.get("content-type") || "";
    let fileBuffer: Buffer | null = null;
    let fileName = "file.bin";
    let mimeType = "application/octet-stream";
    let customCode =
      req.headers.get("x-code") || new URL(req.url).searchParams.get("code") || "";

    if (contentTypeHeader.includes("multipart/form-data")) {
      const formData = await req.formData();
      const fileEntry = formData.get("file") || formData.get("upload");
      const codeEntry = formData.get("code");
      if (typeof codeEntry === "string" && codeEntry) customCode = codeEntry;

      if (!fileEntry || !(fileEntry instanceof Blob)) {
        return NextResponse.json(
          { error: "No file provided in form field 'file'" },
          { status: 400 }
        );
      }

      fileName = (fileEntry as File).name || "upload.bin";
      mimeType = fileEntry.type || "application/octet-stream";
      const arrayBuffer = await fileEntry.arrayBuffer();
      fileBuffer = Buffer.from(arrayBuffer);
    } else {
      // Direct binary stream or text payload
      const arrayBuffer = await req.arrayBuffer();
      if (!arrayBuffer || arrayBuffer.byteLength === 0) {
        return NextResponse.json(
          { error: "Empty request body" },
          { status: 400 }
        );
      }
      fileBuffer = Buffer.from(arrayBuffer);
      fileName = req.headers.get("x-filename") || "piped-data.txt";
      mimeType = req.headers.get("content-type") || "text/plain";
    }

    if (fileBuffer.length > APP_CONFIG.maxCloudSizeBytes) {
      return NextResponse.json(
        { error: `File exceeds limit of ${APP_CONFIG.maxCloudSizeBytes / 1024 / 1024} MB` },
        { status: 413 }
      );
    }

    if (customCode && !CUSTOM_CODE_PATTERN.test(customCode)) {
      return NextResponse.json(
        { error: "Code must be 4-32 characters: letters, numbers, - or _" },
        { status: 400 }
      );
    }

    // Reserve the code before uploading so an existing file is never overwritten.
    // The reservation expires by itself if the upload never finishes.
    let transferId = customCode || generateTransferId();
    let lookupId = transferId.toUpperCase();
    while (!(await sessionStore.setIfAbsent(`cli:${lookupId}`, { pending: true }, 300))) {
      if (customCode) {
        return NextResponse.json(
          { error: `Code "${customCode}" is already taken` },
          { status: 409 }
        );
      }
      transferId = generateTransferId();
      lookupId = transferId;
    }
    reservedKey = `cli:${lookupId}`;
    const safeName = encodeURIComponent(fileName.replace(/[^a-zA-Z0-9._-]/g, "_"));
    const objectKey = `transfers/cli_${lookupId}/${safeName}`;

    await objectStorageService.putObject(objectKey, fileBuffer, mimeType);

    const transferRecord = {
      transferId,
      objectKey,
      fileName,
      fileSize: fileBuffer.length,
      contentType: mimeType,
      createdAt: Date.now(),
      expiresAt: null, // permanent: kept until deleted
    };

    await sessionStore.set(reservedKey, transferRecord);
    reservedKey = null;

    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://qrdown.vercel.app";
    const downloadUrl = `${baseUrl}/api/cli/${transferId}`;
    const command = `curl -sLOJ ${downloadUrl}`;

    const accept = req.headers.get("accept") || "";
    if (accept.includes("application/json")) {
      return NextResponse.json({
        success: true,
        transferId,
        fileName,
        fileSize: fileBuffer.length,
        downloadUrl,
        command,
        expiresInSeconds: null,
        author: "M-Arham07",
      });
    }

    // Format human-friendly terminal plain text
    const kb = (fileBuffer.length / 1024).toFixed(1);
    const sizeStr = fileBuffer.length > 1024 * 1024
      ? `${(fileBuffer.length / (1024 * 1024)).toFixed(2)} MB`
      : `${kb} KB`;

    const textOutput = `--------------------------------------------------------------------------------
Transfer ID:   ${transferId}
File Name:     ${fileName}
File Size:     ${sizeStr}
Download URL:  ${downloadUrl}
Download Cmd:  ${command}
Expires In:    never (permanent)
Engineered by: M-Arham07 (https://github.com/M-Arham07)
--------------------------------------------------------------------------------
`;

    return new NextResponse(textOutput, {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
      status: 201,
    });
  } catch (error) {
    console.error("CLI upload error:", error);
    if (reservedKey) await sessionStore.del(reservedKey).catch(() => {});
    return NextResponse.json(
      { error: "Internal server error during upload" },
      { status: 500 }
    );
  }
}
