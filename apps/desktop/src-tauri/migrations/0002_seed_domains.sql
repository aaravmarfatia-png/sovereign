-- Starter trust list. Weights: 2.0 = human discussion forums, 1.5 = long-lived
-- reference sites, 1.0 = default. Users can block or re-weight any of these.
INSERT OR IGNORE INTO trusted_domains (domain, source, trust_weight, first_seen_year) VALUES
    -- Forums / human discussion
    ('news.ycombinator.com',   'forum',        2.0, 2007),
    ('reddit.com',             'forum',        2.0, 2005),
    ('lobste.rs',              'forum',        2.0, 2012),
    ('stackoverflow.com',      'forum',        2.0, 2008),
    ('stackexchange.com',      'forum',        2.0, 2009),
    ('superuser.com',          'forum',        2.0, 2009),
    ('serverfault.com',        'forum',        2.0, 2009),
    ('askubuntu.com',          'forum',        2.0, 2010),
    ('mathoverflow.net',       'forum',        2.0, 2009),
    ('metafilter.com',         'forum',        2.0, 1999),
    ('discourse.org',          'forum',        1.5, 2013),
    -- Reference / documentation
    ('wikipedia.org',          'seed_pre2023', 1.5, 2001),
    ('wiktionary.org',         'seed_pre2023', 1.5, 2002),
    ('archive.org',            'seed_pre2023', 1.5, 1996),
    ('developer.mozilla.org',  'seed_pre2023', 1.5, 2005),
    ('docs.python.org',        'seed_pre2023', 1.5, 2000),
    ('doc.rust-lang.org',      'seed_pre2023', 1.5, 2015),
    ('man7.org',               'seed_pre2023', 1.5, 2010),
    ('arxiv.org',              'seed_pre2023', 1.5, 1991),
    ('ncbi.nlm.nih.gov',       'seed_pre2023', 1.5, 1988),
    ('github.com',             'seed_pre2023', 1.0, 2008),
    ('gnu.org',                'seed_pre2023', 1.0, 1985),
    ('lwn.net',                'seed_pre2023', 1.5, 1998),
    ('gutenberg.org',          'seed_pre2023', 1.0, 1996),
    ('openstreetmap.org',      'seed_pre2023', 1.0, 2004),
    -- Hobbyist sites with long human-written track records
    ('seriouseats.com',        'seed_pre2023', 1.0, 2006),
    ('ifixit.com',             'seed_pre2023', 1.5, 2003),
    ('allaboutcircuits.com',   'seed_pre2023', 1.0, 2004),
    ('instructables.com',      'seed_pre2023', 1.0, 2005);
