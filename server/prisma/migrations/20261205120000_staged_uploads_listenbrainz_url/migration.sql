-- Scrobbling: Last.fm support removed (its API keys became paid), and users may
-- point ListenBrainz forwarding at their own compatible server.
ALTER TABLE "User" DROP COLUMN "lastfmSessionKey";
ALTER TABLE "User" DROP COLUMN "lastfmUsername";
ALTER TABLE "User" ADD COLUMN "listenBrainzUrl" TEXT;

-- Upload box: files staged for review before they join the library.
CREATE TABLE "StagedUpload" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "contentHash" TEXT NOT NULL,
    "duration" DOUBLE PRECISION NOT NULL,
    "format" TEXT,
    "bitrate" INTEGER,
    "trackNo" INTEGER,
    "discNo" INTEGER,
    "genre" TEXT,
    "year" INTEGER,
    "title" TEXT NOT NULL,
    "artist" TEXT NOT NULL,
    "album" TEXT NOT NULL,
    "coverPath" TEXT,
    "coverCustom" BOOLEAN NOT NULL DEFAULT false,
    "liked" BOOLEAN NOT NULL DEFAULT false,
    "lyricsPlain" TEXT,
    "lyricsSynced" TEXT,
    "lyricsChecked" BOOLEAN NOT NULL DEFAULT false,
    "lyricsFor" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StagedUpload_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StagedUpload_path_key" ON "StagedUpload"("path");
CREATE INDEX "StagedUpload_userId_idx" ON "StagedUpload"("userId");
CREATE INDEX "StagedUpload_createdAt_idx" ON "StagedUpload"("createdAt");
ALTER TABLE "StagedUpload" ADD CONSTRAINT "StagedUpload_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
