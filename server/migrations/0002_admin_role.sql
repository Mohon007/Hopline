-- Hopline schema v2: user roles ('user' | 'admin') and account suspension flag.

ALTER TABLE dbo.users
  ADD role VARCHAR(20) NOT NULL CONSTRAINT df_users_role DEFAULT 'user'
      CONSTRAINT ck_users_role CHECK (role IN ('user', 'admin')),
      disabled_at DATETIME2(3) NULL;
